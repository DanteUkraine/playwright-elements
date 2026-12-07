/**
 * Shared static analysis of the reserved `testIdProps` JSX macro (node-only).
 *
 * ONE implementation is used by the `generate-registry` CLI (`--macro`) and by
 * the Vite adapter (`testIdsPlugin({ macro: true })`), so the generator and the
 * transformer agree on which symbol and which form is a valid stamp:
 *
 *   <dom-element {...testIdProps("watchlist.root")} />
 *   <dom-element {...testIdProps("watchlist.row", rowKey)} />
 *
 * Supported position: a direct JSX spread on a DOM element, at most one stamp
 * per element, and when ordinary spreads are present the stamp must be the last
 * spread so their values cannot overwrite the attribute. Transparent
 * parentheses around the call are allowed. Everything else — aliases, binding
 * the reserved name, passing the stamp to a custom component, calls in other
 * positions, several stamps on one element, an explicit `data-testid` — is a
 * diagnostic with `file:line:col`.
 *
 * Every OTHER spread on a DOM element is held to the strict lane's rule, because
 * in production the stamp is gone and the spread is the only thing left that
 * could write the attribute: a spread the analysis can read key by key must not
 * name the attribute (any case spelling, and a runtime-computed key cannot be
 * excluded at all), and an opaque spread is refused outright unless it is the
 * verified `omitTestIdAttribute(props)` helper — which the transformer forces
 * to strip, since `process.env` is absent in a browser bundle. On a component an
 * opaque spread stays ordinary prop forwarding.
 *
 * The first argument must be a string literal obeying the path grammar. The
 * optional second argument must be a simple identifier resolving (through the
 * TS checker, not just the AST shape) to a `string`-compatible parameter of the
 * current function or a local `const`/loop binding that is initialized on every
 * path reaching the stamp; `any`, potentially uninitialized values, property
 * reads, calls, templates, assignments, conditionals and wrappers are rejected.
 */

import { DEFAULT_TEST_ID_ATTRIBUTE } from '../attribute';
import { TEST_ID_MACRO_NAME, validateStampPath } from '../stamp';
import type { Diagnostic } from './diagnostics';
import type { Ts } from './tsload';

/** One valid stamp found in a TSX module. */
export interface StampRecord {
  /** Dot-separated semantic path, e.g. `watchlist.row`. */
  readonly path: string;
  /** True when the stamp has an instance-key argument. */
  readonly dynamic: boolean;
  /** Identifier text of the key argument, when dynamic (diagnostics only). */
  readonly keyName?: string;
  /** Absolute `file:line:col` of the stamp call. */
  readonly location: string;
}

/** AST nodes of one valid stamp, for the build transformer's text edits. */
export interface StampNode {
  readonly call: import('typescript').CallExpression;
  readonly callee: import('typescript').Identifier;
  readonly spread: import('typescript').JsxSpreadAttribute;
}

export interface StampFileResult {
  readonly stamps: StampRecord[];
  readonly diagnostics: Diagnostic[];
  readonly nodes: StampNode[];
}

type TsApi = Ts;
type Node = import('typescript').Node;
type SourceFile = import('typescript').SourceFile;
type TypeChecker = import('typescript').TypeChecker;
type Type = import('typescript').Type;

const unwrapParens = (ts: TsApi, expression: import('typescript').Expression): import('typescript').Expression => {
  let current = expression;
  while (ts.isParenthesizedExpression(current)) current = current.expression;
  return current;
};

/** Parens plus the transparent TS wrappers (`as`, `satisfies`, `!`). */
const unwrapExpression = (ts: TsApi, expression: import('typescript').Expression): import('typescript').Expression => {
  let current = unwrapParens(ts, expression);
  for (;;) {
    if (ts.isAsExpression(current) || ts.isSatisfiesExpression?.(current) || ts.isNonNullExpression(current)) {
      current = unwrapParens(ts, current.expression);
      continue;
    }
    return current;
  }
};

/**
 * The literal a name is bound to, when it is a `const` and the initializer is a
 * literal. A `let`/`var`/parameter is NOT one value: the read happens at the
 * use, and `let name = "title"; name = attr; obj[name] = …` writes a key the
 * initializer does not describe. Only a `const` proves the value at the read.
 */
const constLiteralText = (
  ts: TsApi,
  checker: TypeChecker | undefined,
  expression: import('typescript').Expression,
): string | undefined => {
  if (!ts.isIdentifier(expression) || !checker) return undefined;
  const symbol = checker.getSymbolAtLocation(expression);
  const declaration = symbol?.declarations?.[0] ?? symbol?.valueDeclaration;
  if (!declaration || !ts.isVariableDeclaration(declaration) || !declaration.initializer) return undefined;
  if (!ts.isVariableDeclarationList(declaration.parent) || (declaration.parent.flags & ts.NodeFlags.Const) === 0) {
    return undefined;
  }
  const init = unwrapParens(ts, declaration.initializer);
  return ts.isStringLiteral(init) || ts.isNumericLiteral(init) ? init.text : undefined;
};

/**
 * The name of an object-literal property or JSX attribute when it is statically
 * known: a plain name, a string/numeric literal, or a computed name whose
 * expression is a literal or a `const` bound to one. A computed name built at
 * runtime (`.join()`, a call, a template) is undefined - the caller decides
 * whether that is a refusal or ordinary data.
 */
const staticPropertyName = (
  ts: TsApi,
  checker: TypeChecker | undefined,
  name: import('typescript').Node,
): string | undefined => {
  if (ts.isIdentifier(name)) return name.text;
  if (ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text;
  if (ts.isComputedPropertyName(name)) {
    const inner = unwrapParens(ts, name.expression);
    if (ts.isStringLiteral(inner) || ts.isNumericLiteral(inner)) return inner.text;
    return constLiteralText(ts, checker, inner);
  }
  return undefined;
};

/**
 * Modules whose `omitTestIdAttribute` export is the verified forwarding helper.
 * A local function that merely spells the name is NOT it: the diagnostics and
 * the transform both key off the import, never off the identifier text.
 */
export const FORWARD_HELPER_NAME = 'omitTestIdAttribute';

export const FORWARD_HELPER_MODULES: ReadonlySet<string> = new Set([
  '@playwright-elements/testids',
  '@playwright-elements/testids/strippable',
  'playwright-elements',
  'playwright-elements/testids',
]);

/** The module specifier of an import specifier/namespace/default import. */
const importModuleOf = (ts: TsApi, declaration: import('typescript').Node): string | undefined => {
  if (!ts.isImportSpecifier(declaration) && !ts.isNamespaceImport(declaration) && !ts.isImportClause(declaration)) {
    return undefined;
  }
  let current: import('typescript').Node | undefined = declaration;
  while (current && !ts.isImportDeclaration(current)) current = current.parent;
  const importDeclaration = current;
  return importDeclaration && ts.isImportDeclaration(importDeclaration) && ts.isStringLiteral(importDeclaration.moduleSpecifier)
    ? importDeclaration.moduleSpecifier.text
    : undefined;
};

/** True when the callee is the package's `omitTestIdAttribute`, resolved by symbol. */
export const isForwardHelperSymbol = (
  ts: TsApi,
  checker: TypeChecker | undefined,
  callee: import('typescript').Expression,
): boolean => {
  if (!checker) return false;
  const target = unwrapExpression(ts, callee);
  if (ts.isIdentifier(target)) {
    const symbol = checker.getSymbolAtLocation(target);
    if (!symbol) return false;
    for (const declaration of symbol.declarations ?? []) {
      if (!ts.isImportSpecifier(declaration)) continue;
      const module = importModuleOf(ts, declaration);
      const imported = (declaration.propertyName ?? declaration.name).text;
      if (module !== undefined && FORWARD_HELPER_MODULES.has(module) && imported === FORWARD_HELPER_NAME) return true;
    }
    // An import of the package export through a supported re-export chain: the
    // alias target's declaration lives in the installed package.
    try {
      const aliased = checker.getAliasedSymbol(symbol);
      for (const declaration of aliased.declarations ?? []) {
        if (/playwright-elements[\\/]testids[\\/](?:lib[\\/])?(?:index|strippable)\.[cm]?[jt]s$/.test(declaration.getSourceFile().fileName.replace(/\\/g, '/'))) {
          return aliased.getName() === FORWARD_HELPER_NAME;
        }
      }
    } catch {
      /* an unresolved alias is simply not the helper */
    }
    return false;
  }
  if (ts.isPropertyAccessExpression(target) && !target.questionDotToken && target.name.text === FORWARD_HELPER_NAME) {
    const symbol = checker.getSymbolAtLocation(target.expression);
    for (const declaration of symbol?.declarations ?? []) {
      if (!ts.isNamespaceImport(declaration)) continue;
      const module = importModuleOf(ts, declaration);
      if (module !== undefined && FORWARD_HELPER_MODULES.has(module)) return true;
    }
  }
  return false;
};

/** The call expression when `node` is the callee of a macro call, else undefined. */
const macroCallOf = (ts: TsApi, node: Node): import('typescript').CallExpression | undefined => {
  const parent = node.parent;
  if (parent && ts.isCallExpression(parent) && parent.expression === node) return parent;
  return undefined;
};

/** The spread attribute when `call` (modulo transparent parens) is a JSX spread, else undefined. */
const stampSpreadOf = (ts: TsApi, call: import('typescript').CallExpression): import('typescript').JsxSpreadAttribute | undefined => {
  let expression: import('typescript').Expression = call;
  while (ts.isParenthesizedExpression(expression.parent)) expression = expression.parent;
  const parent = expression.parent;
  if (parent && ts.isJsxSpreadAttribute(parent)) return parent;
  return undefined;
};

const isDomTag = (ts: TsApi, tagName: import('typescript').JsxTagNameExpression): boolean =>
  ts.isIdentifier(tagName) && /^[a-z]/.test(tagName.text);

const isFunctionLike = (ts: TsApi, node: Node): boolean =>
  ts.isFunctionDeclaration(node) ||
  ts.isFunctionExpression(node) ||
  ts.isArrowFunction(node) ||
  ts.isMethodDeclaration(node) ||
  ts.isConstructorDeclaration(node) ||
  ts.isGetAccessorDeclaration(node) ||
  ts.isSetAccessorDeclaration(node);

const enclosingFunction = (ts: TsApi, node: Node): Node | undefined => {
  let current = node.parent;
  while (current) {
    if (isFunctionLike(ts, current)) return current;
    current = current.parent;
  }
  return undefined;
};

/** The parameter a declaration is nested in (binding elements of a destructured parameter included), or undefined. */
const enclosingParameter = (ts: TsApi, node: Node): Node | undefined => {
  let current: Node | undefined = node;
  while (current) {
    if (ts.isParameter(current)) return current;
    if (isFunctionLike(ts, current) && current !== node) return undefined;
    current = current.parent;
  }
  return undefined;
};

const isInside = (node: Node, ancestor: Node): boolean => {
  let current: Node | undefined = node;
  while (current) {
    if (current === ancestor) return true;
    current = current.parent;
  }
  return false;
};

/** The statement a declaration belongs to, for the statement-list walk. */
const owningStatement = (ts: TsApi, declaration: Node): Node | undefined => {
  let current: Node | undefined = declaration;
  while (current) {
    const parent: Node | undefined = current.parent;
    if (!parent) return undefined;
    if (
      ts.isSourceFile(parent) ||
      ts.isBlock(parent) ||
      ts.isModuleBlock(parent) ||
      ts.isCaseClause(parent) ||
      ts.isDefaultClause(parent)
    ) {
      return current;
    }
    // `for (const row of keys)` / `for (const i = 0; …)`: the loop governs it.
    if (
      (ts.isForStatement(parent) || ts.isForOfStatement(parent) || ts.isForInStatement(parent)) &&
      (parent as unknown as { initializer?: Node }).initializer === current
    ) {
      return parent;
    }
    current = parent;
  }
  return undefined;
};

/**
 * True when `declaration` is guaranteed initialized every time `use` runs.
 *
 * Being earlier in the file is not enough: a `const` in `case 0:` has finished
 * its initializer by the time a stamp in `case 1:` is reached in the text, yet
 * the path that reaches the stamp never ran it - tsc reports TS2454 for the
 * same shape and the browser throws at render time. The declaration must share
 * the statement list with the statement that reaches the stamp and precede it,
 * or sit in an enclosing block before that block's statement; a loop binding is
 * live everywhere inside its own loop.
 */
const isLiveAt = (ts: TsApi, declaration: Node, use: Node): boolean => {
  const owner = owningStatement(ts, declaration);
  if (!owner) return false;
  if (ts.isForOfStatement(owner) || ts.isForInStatement(owner)) {
    // The right-hand side of `of`/`in` is evaluated BEFORE the first iteration
    // binding exists, so a stamp there reads a dead binding even though it sits
    // inside the loop node (the browser throws at render time, tsc reports
    // TS2454). Only the body runs after the binding is initialized.
    const statement = (owner as unknown as { statement?: Node }).statement;
    return statement !== undefined && isInside(use, statement);
  }
  if (ts.isForStatement(owner)) {
    // `for (const i = init(); …)`: the initializer runs at entry, so a stamp
    // inside any initializer expression (including the declaration's own) is
    // before the binding. Condition, incrementor and body run after it.
    const initializer = (owner as unknown as { initializer?: Node }).initializer;
    if (initializer && isInside(use, initializer)) return false;
    return isInside(use, owner);
  }
  let child: Node = use;
  let parent: Node | undefined = use.parent;
  while (parent) {
    if (
      ts.isBlock(parent) ||
      ts.isSourceFile(parent) ||
      ts.isModuleBlock(parent) ||
      ts.isCaseClause(parent) ||
      ts.isDefaultClause(parent)
    ) {
      const statements = (parent as unknown as { statements?: readonly Node[] }).statements ?? [];
      const ownerIndex = statements.indexOf(owner);
      if (ownerIndex >= 0) {
        const childIndex = statements.indexOf(child);
        return childIndex >= 0 && ownerIndex < childIndex;
      }
    }
    child = parent;
    parent = parent.parent;
  }
  return false;
};

/** A binding occurrence of an identifier (its declaration name), not a reference. */
const isBindingName = (ts: TsApi, ident: import('typescript').Identifier): boolean => {
  const parent = ident.parent;
  if (!parent) return false;
  if (
    ts.isVariableDeclaration(parent) ||
    ts.isParameter(parent) ||
    ts.isBindingElement(parent) ||
    ts.isFunctionDeclaration(parent) ||
    ts.isClassDeclaration(parent) ||
    ts.isImportSpecifier(parent) ||
    ts.isImportClause(parent) ||
    ts.isNamespaceImport(parent) ||
    ts.isMethodDeclaration(parent) ||
    ts.isPropertyDeclaration(parent) ||
    ts.isEnumDeclaration(parent) ||
    ts.isTypeAliasDeclaration(parent) ||
    ts.isInterfaceDeclaration(parent)
  ) {
    return (parent as { name?: Node }).name === ident;
  }
  return false;
};

/**
 * Every binding occurrence of `name` in the file, whatever kind it is: a
 * `const`/`let`/`var`, a parameter, a destructured element, a function, class or
 * enum declaration, an import. Without a checker this is the only evidence that
 * a name has one meaning in the module; more than one says the text alone
 * cannot tell which binding a read resolves to.
 */
const declarationsNamedIn = (ts: TsApi, sourceFile: SourceFile, name: string): Node[] => {
  const found: Node[] = [];
  const scan = (node: Node): void => {
    // The DECLARATION is the binding's owner (the variable declaration, the
    // parameter, the binding element), not the name identifier inside it.
    if (ts.isIdentifier(node) && node.text === name && isBindingName(ts, node) && node.parent) found.push(node.parent);
    ts.forEachChild(node, scan);
  };
  scan(sourceFile);
  return found;
};

/**
 * string, string literal, a union made only of those, or an intersection that is
 * string-compatible (a branded `string & { readonly __brand: unique symbol }`)
 * — never `any`, `unknown`, a non-string primitive or a union with undefined.
 */
const isStringLike = (ts: TsApi, type: Type): boolean => {
  if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return false;
  if (type.flags & (ts.TypeFlags.String | ts.TypeFlags.StringLiteral | ts.TypeFlags.TemplateLiteral)) return true;
  const parts = (type as unknown as { types?: Type[] }).types;
  if (!parts || !(type.flags & (ts.TypeFlags.Union | ts.TypeFlags.Intersection))) return false;
  if (type.flags & ts.TypeFlags.Union) return parts.every((part) => isStringLike(ts, part));
  // Intersection: at least one constituent must be string-like, and no
  // constituent may be a primitive that cannot be a string (a brand is an
  // object type, so it is allowed next to the string).
  const incompatible = ts.TypeFlags.Number | ts.TypeFlags.NumberLiteral | ts.TypeFlags.Boolean |
    ts.TypeFlags.BooleanLiteral | ts.TypeFlags.BigInt | ts.TypeFlags.BigIntLiteral |
    ts.TypeFlags.ESSymbol | ts.TypeFlags.Undefined | ts.TypeFlags.Null | ts.TypeFlags.Void;
  return parts.some((part) => isStringLike(ts, part)) && parts.every((part) => (part.flags & incompatible) === 0);
};

/**
 * The element-access key when it is statically known: a literal, or a `const`
 * bound to one. The key is what it is AT THE WRITE, so a `let` that was
 * reassigned (`let name = "title"; name = attr; obj[name] = …`) has no static
 * key at all - the initializer describes a value the write never used.
 */
const staticElementKey = (
  ts: TsApi,
  checker: TypeChecker | undefined,
  expression: import('typescript').Expression,
): string | undefined => {
  const inner = unwrapExpression(ts, expression);
  if (ts.isStringLiteral(inner) || ts.isNumericLiteral(inner)) return inner.text;
  return constLiteralText(ts, checker, inner);
};

/** A write that can put the policed attribute into an object a spread reads. */
export interface SpreadMutation {
  /** `raw` names the attribute; `written` cannot be excluded at all. */
  readonly kind: 'raw' | 'written';
  readonly node: Node;
}

/**
 * Names a spread object is reachable by in this module: its own binding plus
 * every local binding initialized from it (`const alias = props`, chains
 * included). A write through any of them mutates the object the element
 * spreads, so the object literal alone is not evidence of what renders.
 */
const spreadBindingNames = (
  ts: TsApi,
  checker: TypeChecker | undefined,
  sourceFile: SourceFile,
  declaration: Node,
): Set<string> => {
  const names = new Set<string>();
  const own = (declaration as { name?: Node }).name;
  if (!own || !ts.isIdentifier(own)) return names;
  names.add(own.text);
  // With a checker the chain is followed by SYMBOL, so a same-named binding in
  // another scope is not mistaken for an alias. Without one the text is the
  // only evidence left, and a false positive can only make the build stricter.
  const symbols = new Set<unknown>();
  if (checker) {
    const symbol = checker.getSymbolAtLocation(own);
    if (symbol) symbols.add(symbol);
  }
  for (let changed = true; changed; ) {
    changed = false;
    const visit = (node: Node): void => {
      if (!ts.isVariableDeclaration(node) || !node.initializer || !ts.isIdentifier(node.name)) {
        ts.forEachChild(node, visit);
        return;
      }
      const init = unwrapExpression(ts, node.initializer);
      if (!ts.isIdentifier(init)) {
        ts.forEachChild(node, visit);
        return;
      }
      let aliases = names.has(init.text) && !checker;
      if (checker && symbols.size) {
        const symbol = checker.getSymbolAtLocation(init);
        aliases = !!symbol && symbols.has(symbol);
      }
      if (aliases && !names.has(node.name.text)) {
        names.add(node.name.text);
        if (checker) {
          const symbol = checker.getSymbolAtLocation(node.name);
          if (symbol) symbols.add(symbol);
        }
        changed = true;
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }
  return names;
};

/** A write one summarized function performs into one of its parameters. */
type ParameterWrite = 'raw' | 'unknown';

/**
 * The parameter writes of a function, as call-site argument indexes: `writes`
 * holds the positions written under a key the function spells (or under one it
 * cannot read), and `rest` marks a rest parameter whose writes may hit any
 * argument from `index` on.
 */
interface ParameterSummary {
  readonly writes: Map<number, ParameterWrite>;
  readonly rest?: { readonly index: number; readonly verdict: ParameterWrite };
}

/**
 * The function a call target denotes, when it is one this program declares:
 * `decorate(…)`, `helpers.decorate(…)` through a namespace import, and the same
 * reached through a re-export. A package import, a dynamic value or a method of
 * an object stays undefined - nothing here proves what it does.
 */
const callableOf = (
  ts: TsApi,
  checker: TypeChecker,
  callee: import('typescript').Expression,
): import('typescript').FunctionLikeDeclaration | undefined => {
  const target = unwrapExpression(ts, callee);
  const ident = ts.isIdentifier(target)
    ? target
    : ts.isPropertyAccessExpression(target) && !target.questionDotToken
      ? target.name
      : undefined;
  if (!ident) return undefined;
  let symbol = checker.getSymbolAtLocation(ident);
  if (!symbol) return undefined;
  if (symbol.flags & ts.SymbolFlags.Alias) {
    try {
      symbol = checker.getAliasedSymbol(symbol);
    } catch {
      return undefined;
    }
  }
  for (const declaration of symbol.declarations ?? []) {
    if (
      ts.isFunctionDeclaration(declaration) ||
      ts.isFunctionExpression(declaration) ||
      ts.isArrowFunction(declaration) ||
      ts.isMethodDeclaration(declaration) ||
      ts.isConstructorDeclaration(declaration)
    ) {
      return declaration;
    }
    if (ts.isVariableDeclaration(declaration) && declaration.initializer) {
      const init = unwrapExpression(ts, declaration.initializer);
      if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) return init;
    }
  }
  return undefined;
};

/**
 * What a call can write into its arguments, read from the callee's own body.
 *
 * A helper that reads its parameter (`read(props)`), or writes only a key it
 * spells (`touch(a) { a.title = … }`), cannot add the policed attribute, so the
 * spread stays provable; one that writes a key it cannot read
 * (`decorate(obj, name) { obj[name] = … }`), hands the parameter to another
 * unresolved call, or returns it, can. `undefined` means the body could not be
 * read at all (an unresolvable callee, a cycle, a package import) and the call
 * is a handoff into code this analysis never sees.
 */
const parameterWritesOf = (
  ts: TsApi,
  checker: TypeChecker | undefined,
  callee: import('typescript').Expression,
  attribute: string,
  depth = 0,
  visiting: Set<Node> = new Set(),
): ParameterSummary | undefined => {
  if (!checker || depth > 4) return undefined;
  const fn = callableOf(ts, checker, callee);
  // A cycle re-entered while its own summary is still being computed proves
  // nothing about this call, so it is a handoff, not an empty summary.
  if (!fn || visiting.has(fn)) return undefined;
  const policed = attribute.toLowerCase();
  /** Parameter symbol -> its argument index, and whether it is the rest one. */
  const parameters = new Map<unknown, { index: number; rest: boolean }>();
  fn.parameters.forEach((parameter, index) => {
    if (!ts.isIdentifier(parameter.name)) return;
    const symbol = checker.getSymbolAtLocation(parameter.name);
    if (symbol) parameters.set(symbol, { index, rest: parameter.dotDotDotToken !== undefined });
  });
  const writes = new Map<number, ParameterWrite>();
  const state: { writes: Map<number, ParameterWrite>; rest?: { index: number; verdict: ParameterWrite } } = { writes };
  const mark = (slot: { index: number; rest: boolean }, verdict: ParameterWrite): void => {
    if (slot.rest) {
      if (state.rest?.verdict !== 'raw') state.rest = { index: slot.index, verdict };
      return;
    }
    if (writes.get(slot.index) !== 'raw') writes.set(slot.index, verdict);
  };
  const judgeKey = (slot: { index: number; rest: boolean }, key: string | undefined | 'unknown'): void => {
    if (key === 'unknown') mark(slot, 'unknown');
    else if (typeof key === 'string' && key.toLowerCase() === policed) mark(slot, 'raw');
  };
  /** The argument index when it is a literal (`items[1]`) or a const bound to one. */
  const elementIndex = (expression: import('typescript').Expression): number | undefined => {
    const key = staticElementKey(ts, checker, expression);
    if (key === undefined || !/^\d+$/.test(key)) return undefined;
    return Number(key);
  };
  /** The parameter slot a write target or argument denotes, when it is one. */
  const slotOf = (expression: import('typescript').Expression | undefined): { index: number; rest: boolean } | undefined => {
    if (!expression) return undefined;
    const inner = unwrapExpression(ts, expression);
    if (ts.isIdentifier(inner)) {
      const symbol = checker.getSymbolAtLocation(inner);
      const slot = symbol ? parameters.get(symbol) : undefined;
      return slot ? { ...slot } : undefined;
    }
    // `items[1]` on a rest parameter is the ARGUMENT at restIndex + 1, not a
    // key of the rest array.
    if (ts.isElementAccessExpression(inner)) {
      const base = slotOf(inner.expression);
      if (base?.rest) {
        const at = elementIndex(inner.argumentExpression);
        if (at !== undefined) return { index: base.index + at, rest: false };
      }
    }
    return undefined;
  };
  /** True when the expression reads a rest parameter at a runtime index. */
  const unknownRestOf = (expression: import('typescript').Expression | undefined): { index: number; rest: boolean } | undefined => {
    if (!expression) return undefined;
    const inner = unwrapExpression(ts, expression);
    if (!ts.isElementAccessExpression(inner)) return undefined;
    const base = slotOf(inner.expression);
    return base?.rest && elementIndex(inner.argumentExpression) === undefined ? base : undefined;
  };

  // A callee that reads `arguments` reaches positions its parameter list does
  // not name, so no argument index bounds it.
  let usesArguments = false;
  const scanArguments = (node: Node): void => {
    if (usesArguments) return;
    // `foo.arguments` is a property NAME, not the implicit binding.
    if (
      ts.isIdentifier(node) &&
      node.text === 'arguments' &&
      !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)
    ) {
      usesArguments = true;
      return;
    }
    ts.forEachChild(node, scanArguments);
  };
  if (fn.body) scanArguments(fn.body);
  if (usesArguments) return undefined;

  /**
   * True when the reference is used the one way this summary bounds it: as the
   * base of a property/element access (a read, or a write judged below) or as a
   * direct argument of a call (judged below). Every other use - `return o`,
   * `x = o`, `{ o }`, `[o]`, `o === y` - hands the object to code this body does
   * not own, and the caller may write any key through it.
   */
  const boundedUse = (node: Node): boolean => {
    const parent = node.parent;
    if (!parent) return false;
    if (
      (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) &&
      parent.expression === node
    ) {
      return true;
    }
    return ts.isCallExpression(parent) && parent.arguments.some((argument) => argument === node);
  };

  visiting.add(fn);
  const visit = (node: Node): void => {
    if (ts.isIdentifier(node)) {
      const symbol = checker.getSymbolAtLocation(node);
      const slot = symbol ? parameters.get(symbol) : undefined;
      if (slot && !boundedUse(node)) mark(slot, 'unknown');
    }
    // A write through any spelling: `o[k] = v`, `delete o[k]`, a mutator call.
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
    ) {
      const left = node.left;
      if (ts.isPropertyAccessExpression(left) || ts.isElementAccessExpression(left)) {
        const slot = slotOf(left.expression);
        if (slot) {
          judgeKey(slot, ts.isPropertyAccessExpression(left) ? left.name.text : staticElementKey(ts, checker, left.argumentExpression) ?? 'unknown');
        } else {
          // `items[k][name]` can hit any argument from `k` on.
          const open = unknownRestOf(left.expression);
          if (open) mark(open, 'unknown');
        }
      }
    }
    if (ts.isDeleteExpression(node)) {
      const target = node.expression;
      if (ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target)) {
        const slot = slotOf(target.expression);
        if (slot) judgeKey(slot, ts.isPropertyAccessExpression(target) ? target.name.text : staticElementKey(ts, checker, target.argumentExpression) ?? 'unknown');
      }
    }
    if (ts.isCallExpression(node) && !node.questionDotToken) {
      // The parameter leaves this body: either the callee's own summary maps
      // back onto this function's parameters, or it is a handoff.
      const forwarded = node.arguments
        .map((argument, index) => ({ index, slot: slotOf(argument) }))
        .filter((entry): entry is { index: number; slot: { index: number; rest: boolean } } => entry.slot !== undefined);
      const receiver = ts.isPropertyAccessExpression(node.expression) ? slotOf(node.expression.expression) : undefined;
      const calleeSummary = forwarded.length || receiver ? parameterWritesOf(ts, checker, node.expression, attribute, depth + 1, visiting) : undefined;
      for (const entry of forwarded) {
        const verdict = calleeSummary === undefined ? 'unknown' : calleeSummary.writes.get(entry.index) ?? (entry.slot.rest ? calleeSummary.rest?.verdict : undefined);
        if (verdict) mark(entry.slot, verdict);
      }
      if (receiver) {
        // A method on the parameter: its own summary maps argument 0 onto the
        // receiver, anything unresolved could write the receiver outright.
        const verdict = calleeSummary === undefined ? 'unknown' : calleeSummary.writes.get(0) ?? calleeSummary.rest?.verdict;
        if (verdict) mark(receiver, verdict);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(fn.body ?? fn);
  visiting.delete(fn);
  return state;
};

/**
 * A write into a spread object after its declaration: a direct property write,
 * a write through an alias, `delete`, `Object.assign`/`defineProperty` or a
 * `Reflect` mutator. A statically named non-attribute key cannot introduce the
 * policed attribute; a key computed at runtime (or an assign/defineProperties
 * whose source is opaque) can, so it is refused. The object literal a spread
 * starts as is not what the element renders once anything writes into it.
 */
export interface SpreadMutationOptions {
  /**
   * Judge a CALL that receives the spread object — as an argument
   * (`decorate(props, attr)`) or as a method receiver (`props.update()`) — as a
   * write into it. Macro mode passes `true`: the object is handed to a binding
   * this module never sees, and a key composed at runtime
   * (`['data','testid'].join(…)`) is invisible to the artifact scan, so the
   * static rule is the only net. The strict lane leaves it off and judges these
   * shapes on the emitted artifact (`RETAINED_ATTRIBUTE`), which is its
   * published contract.
   */
  readonly calls?: boolean;
}

export const findSpreadMutation = (
  ts: TsApi,
  checker: TypeChecker | undefined,
  sourceFile: SourceFile,
  declaration: Node,
  attribute: string,
  options: SpreadMutationOptions = {},
): SpreadMutation | undefined => {
  const names = spreadBindingNames(ts, checker, sourceFile, declaration);
  if (!names.size) return undefined;
  const declaredAt = declaration.getStart(sourceFile);
  const policed = attribute.toLowerCase();
  let found: SpreadMutation | undefined;
  const keyOf = (target: import('typescript').Expression): string | undefined | 'unknown' => {
    if (ts.isPropertyAccessExpression(target) && !target.questionDotToken) return target.name.text;
    if (ts.isElementAccessExpression(target) && !target.questionDotToken) {
      const key = staticElementKey(ts, checker, target.argumentExpression);
      return key === undefined ? 'unknown' : key;
    }
    return undefined;
  };
  const judge = (key: string | undefined | 'unknown', node: Node): void => {
    if (key === 'unknown') found = { kind: 'written', node };
    else if (typeof key === 'string' && key.toLowerCase() === policed) found = { kind: 'raw', node };
  };
  const targetIsObject = (target: import('typescript').Expression | undefined): boolean => {
    if (!target) return false;
    const inner = unwrapExpression(ts, target);
    return ts.isIdentifier(inner) && names.has(inner.text);
  };
  const visit = (node: Node): void => {
    if (found) return;
    const afterDeclaration = node.getStart(sourceFile) > declaredAt;
    if (
      afterDeclaration &&
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
    ) {
      const left = node.left;
      if ((ts.isPropertyAccessExpression(left) || ts.isElementAccessExpression(left)) && targetIsObject(left.expression)) {
        judge(keyOf(left), left);
      }
    }
    if (afterDeclaration && ts.isDeleteExpression(node)) {
      const target = node.expression;
      if ((ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target)) && targetIsObject(target.expression)) {
        judge(keyOf(target), target);
      }
    }
    if (afterDeclaration && ts.isCallExpression(node) && !node.questionDotToken) {
      const callee = node.expression.getText(sourceFile);
      const mutators = ['Object.defineProperty', 'Object.defineProperties', 'Reflect.defineProperty', 'Reflect.set', 'Reflect.deleteProperty'];
      const mutator = mutators.includes(callee) && targetIsObject(node.arguments[0]);
      const assign = callee === 'Object.assign' && targetIsObject(node.arguments[0]);
      if (mutator) {
        // `Object.defineProperties` takes a descriptor MAP: every key in it is
        // written. A mutator with too few arguments describes no key either.
        if (callee === 'Object.defineProperties' || node.arguments.length < 2) found = { kind: 'written', node };
        else {
          // The key argument is a plain expression (`Reflect.set(props, attr, …)`),
          // not a member target, so `keyOf` does not apply. An unreadable key is
          // 'unknown', never "no key": the old code passed `undefined` straight
          // to `judge`, and a composed `attr` slipped past the mutator.
          const key = staticElementKey(ts, checker, node.arguments[1]);
          judge(key === undefined ? 'unknown' : key, node.arguments[1]);
        }
      }
      if (assign) found = { kind: 'written', node };
      if (!found && !mutator && !assign && options.calls) {
        // Passing the object to a call hands it to a different binding:
        // `decorate(props, attr)` writes `obj[name]` inside the callee, where
        // neither the object nor the key is the one written here. The callee's
        // OWN summary decides: a helper that only reads the object, or writes a
        // key it spells, cannot add the attribute and keeps the spread
        // provable; one that writes a key it cannot read, or hands the object
        // on to code this analysis never sees, can.
        const index = node.arguments.findIndex((candidate) => targetIsObject(candidate));
        // A method call ON the object (`props.update(…)`) can mutate its own
        // receiver the same way.
        const receiver =
          ts.isPropertyAccessExpression(node.expression) && targetIsObject(node.expression.expression)
            ? node.expression.expression
            : undefined;
        if (index >= 0 || receiver) {
          const summary = parameterWritesOf(ts, checker, node.expression, attribute);
          const verdict =
            summary === undefined
              ? 'unknown'
              : index >= 0
                ? summary.writes.get(index) ?? summary.rest?.verdict
                : summary.writes.get(0);
          if (verdict === 'raw') found = { kind: 'raw', node: node.arguments[index] ?? receiver ?? node };
          else if (verdict === 'unknown') found = { kind: 'written', node: node.arguments[index] ?? receiver ?? node };
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
};

/**
 * Analyzes one TSX/JSX source file for macro stamps. `checker` is required to
 * accept a keyed stamp — without it a keyed stamp is a `MACRO_ANALYSIS` error,
 * never a silent pass (static stamps are fully validated syntactically).
 */
export function analyzeStamps(
  ts: TsApi,
  sourceFile: SourceFile,
  checker: TypeChecker | undefined,
  fileName: string,
  attribute: string = DEFAULT_TEST_ID_ATTRIBUTE,
): StampFileResult {
  const stamps: StampRecord[] = [];
  const diagnostics: Diagnostic[] = [];
  const nodes: StampNode[] = [];

  const position = (node: Node): string => {
    const { line, character } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
    return `${fileName.replace(/\\/g, '/')}:${line + 1}:${character + 1}`;
  };
  const error = (code: string, node: Node, message: string, related?: string): void => {
    diagnostics.push({ code, location: position(node), message, related });
  };

  const validateKeyArgument = (
    call: import('typescript').CallExpression,
    keyIdent: import('typescript').Identifier,
  ): void => {
    if (!checker) {
      error(
        'MACRO_ANALYSIS',
        keyIdent,
        `the instance key ${JSON.stringify(keyIdent.text)} cannot be verified without the TypeScript checker; the build/generator must analyze the file with a type checker, an unverified key is never accepted`,
      );
      return;
    }
    const fn = enclosingFunction(ts, call);
    if (!fn) {
      error('MACRO_KEY_BINDING', keyIdent, 'the stamp is not inside a function, so the key has no current-function binding to resolve to');
      return;
    }
    const symbol = checker.getSymbolAtLocation(keyIdent);
    const declaration = symbol?.declarations?.[0] ?? symbol?.valueDeclaration;
    let bound = false;
    const param = declaration ? enclosingParameter(ts, declaration) : undefined;
    const enclosing = enclosingParameter(ts, call);
    if (param && ts.isParameter(param) && param.parent === fn) {
      bound = true;
      // A default initializer runs before the parameters to its right exist, so
      // a key declared later in the same list (or the parameter declaring this
      // initializer) is in its temporal dead zone — tsc reports TS2373 for the
      // same shape, and the browser throws at render time.
      if (enclosing && ts.isParameter(enclosing) && enclosing.parent === fn) {
        const owner = fn as unknown as { parameters?: readonly Node[] };
        const parameters = owner.parameters ? Array.from(owner.parameters) : [];
        const enclosingIndex = parameters.indexOf(enclosing);
        const keyIndex = parameters.indexOf(param);
        if (enclosingIndex >= 0 && keyIndex >= 0 && keyIndex >= enclosingIndex) {
          error(
            'MACRO_KEY_BINDING',
            keyIdent,
            `the instance key ${JSON.stringify(keyIdent.text)} is read inside the default initializer of parameter ${JSON.stringify((enclosing as { name?: Node }).name?.getText(sourceFile) ?? '')} but is declared ${keyIndex === enclosingIndex ? 'by that very parameter' : 'after it'}; a default initializer runs before the parameters to its right exist, so the key is in its temporal dead zone (tsc reports TS2373 here) — read only parameters declared BEFORE the initializer, or move the stamp into the function body`,
          );
          return;
        }
      }
    } else if (declaration) {
      // `const key = expr` and `const { key } = expr` are the same binding: the
      // symbol of a destructured name declares a BindingElement inside the
      // VariableDeclaration that owns the initializer.
      const variable = ts.isBindingElement(declaration)
        ? (declaration.parent && ts.isVariableDeclaration(declaration.parent.parent) ? declaration.parent.parent : undefined)
        : ts.isVariableDeclaration(declaration)
          ? declaration
          : undefined;
      if (
        variable &&
        ts.isVariableDeclarationList(variable.parent) &&
        (variable.parent.flags & ts.NodeFlags.Const) !== 0 &&
        isInside(variable, fn) &&
        // The binding must be initialized on EVERY path that reaches the stamp:
        // a stamp inside that very initializer reads it in its dead zone
        // (`const view = <div {...testIdProps('a.b', view)} />`), and a `const`
        // in another `switch` branch is never initialized on this path.
        isLiveAt(ts, variable, call)
      ) {
        bound = true;
      }
    }
    if (!bound) {
      const what = declaration ? ts.SyntaxKind[declaration.kind] : 'an unresolved symbol';
      error(
        'MACRO_KEY_BINDING',
        keyIdent,
        `the instance key ${JSON.stringify(keyIdent.text)} must resolve to a parameter of the current function, a local const or a loop binding that is initialized on every path reaching the stamp (found ${what}); a const declared after the stamp, one declared in another branch (a different switch case, an if-block), a let, an import or a module-level binding is not accepted`,
      );
      return;
    }
    const type = checker.getTypeAtLocation(keyIdent);
    if (!isStringLike(ts, type)) {
      error(
        'MACRO_KEY_TYPE',
        keyIdent,
        `the instance key ${JSON.stringify(keyIdent.text)} must be typed string, got ${checker.typeToString(type)}; any, unknown, unions with undefined and non-string types are rejected`,
      );
    }
  };

  const validateStampCall = (
    call: import('typescript').CallExpression,
    spread: import('typescript').JsxSpreadAttribute,
    opening: import('typescript').JsxOpeningElement | import('typescript').JsxSelfClosingElement,
  ): void => {
    if (!isDomTag(ts, opening.tagName)) {
      error(
        'MACRO_NON_DOM',
        spread,
        `the stamp may only spread onto a DOM element; ${opening.tagName.getText(sourceFile)} is a component/member — move the stamp onto the DOM element inside it`,
      );
    }
    const spreads = opening.attributes.properties.filter((p) => ts.isJsxSpreadAttribute(p));
    const stampIndex = spreads.indexOf(spread);
    if (stampIndex >= 0 && stampIndex !== spreads.length - 1) {
      error(
        'MACRO_NOT_LAST',
        spread,
        'the stamp must be the LAST spread on the element, otherwise an ordinary spread after it would overwrite the test ID attribute in E2E',
      );
    }
    const args = call.arguments;
    if (args.length === 0) {
      error('MACRO_NO_ARGUMENTS', call, 'testIdProps() needs the semantic path as its first argument, e.g. testIdProps("watchlist.root")');
      return;
    }
    if (args.length > 2) {
      error('MACRO_TOO_MANY_ARGUMENTS', call, `testIdProps() takes at most two arguments (path, key), got ${args.length}`);
      return;
    }
    const first = unwrapParens(ts, args[0]);
    if (!ts.isStringLiteral(first)) {
      error(
        'MACRO_PATH_NOT_LITERAL',
        args[0],
        'the first argument of the stamp must be a string literal with the semantic path, e.g. testIdProps("watchlist.root"); computed paths are not allowed because the registry is generated statically',
      );
      return;
    }
    const pathError = validateStampPath(first.text);
    if (pathError) {
      error('MACRO_INVALID_PATH', first, `invalid stamp path ${JSON.stringify(first.text)}: ${pathError}`);
      return;
    }
    let dynamic = false;
    let keyName: string | undefined;
    if (args.length === 2) {
      const second = unwrapParens(ts, args[1]);
      if (!ts.isIdentifier(second)) {
        error(
          'MACRO_KEY_FORM',
          args[1],
          'the second argument of the stamp must be a simple identifier bound to a string parameter of the current function or a local const initialized before the stamp; property reads (row.id), calls, template strings, assignments, conditional expressions and wrappers are rejected — compute the key into a const first, that computation stays ordinary component code',
        );
      } else {
        dynamic = true;
        keyName = second.text;
        validateKeyArgument(call, second);
      }
    }
    stamps.push({ path: first.text, dynamic, keyName, location: position(call) });
  };

  /**
   * The object literal a spread expression statically denotes, if any: an inline
   * literal, or one reached through a `const` binding (aliases included), plus
   * the declarations along that chain - the innermost one OWNS the literal and
   * is where a later write is looked for. A runtime-computed spread stays
   * unresolved.
   */
  const objectLiteralOf = (
    expression: import('typescript').Expression,
    depth = 0,
  ): { literal: import('typescript').ObjectLiteralExpression; declarations: import('typescript').VariableDeclaration[] } | undefined => {
    if (depth > 4) return undefined;
    const inner = unwrapExpression(ts, expression);
    if (ts.isObjectLiteralExpression(inner)) return { literal: inner, declarations: [] };
    if (!ts.isIdentifier(inner)) return undefined;
    if (!checker) {
      // No program behind this module (a file Vite bundles though no tsconfig
      // includes it), so the symbol cannot be resolved. The name must then mean
      // ONE thing in the file: a name declared exactly once has a single
      // binding, so its literal is the one this spread reads. A repeated name
      // (a component parameter `props` beside a module-level `const props`, a
      // `let` in another block) cannot be resolved without a checker - reading
      // the const for it judged the spread by a literal it never reads, so the
      // spread stays opaque and is refused instead.
      const declarations = declarationsNamedIn(ts, sourceFile, inner.text);
      if (declarations.length !== 1) return undefined;
      const only = declarations[0];
      if (!ts.isVariableDeclaration(only) || !only.initializer) return undefined;
      if (!ts.isVariableDeclarationList(only.parent) || (only.parent.flags & ts.NodeFlags.Const) === 0) return undefined;
      const resolved = objectLiteralOf(only.initializer, depth + 1);
      return resolved && { ...resolved, declarations: [...resolved.declarations, only] };
    }
    const symbol = checker.getSymbolAtLocation(inner);
    const declaration = symbol?.declarations?.[0] ?? symbol?.valueDeclaration;
    if (!declaration || !ts.isVariableDeclaration(declaration)) return undefined;
    if (!ts.isVariableDeclarationList(declaration.parent) || (declaration.parent.flags & ts.NodeFlags.Const) === 0) return undefined;
    if (!declaration.initializer) return undefined;
    const resolved = objectLiteralOf(declaration.initializer, depth + 1);
    return resolved && { ...resolved, declarations: [...resolved.declarations, declaration] };
  };

  /**
   * One JSX spread on a DOM element, judged the way the strict lane judges it:
   * a spread can carry the reserved attribute under a runtime-computed key, and
   * no artifact scan can see a name built at render time, so only a spread the
   * analysis can read key by key - or the verified forwarding helper - is
   * accepted there. On a component an opaque spread stays ordinary forwarding;
   * a key the analysis CAN read must still not be the attribute.
   */
  type SpreadVerdict =
    | { readonly kind: 'ok' }
    | { readonly kind: 'raw'; readonly node: Node }
    | { readonly kind: 'computed'; readonly node: Node }
    | { readonly kind: 'helper'; readonly node: Node }
    | { readonly kind: 'optional'; readonly node: Node }
    | { readonly kind: 'written'; readonly node: Node }
    | { readonly kind: 'opaque'; readonly node: Node };

  const classifyLiteral = (
    literal: import('typescript').ObjectLiteralExpression,
    dom: boolean,
    depth: number,
  ): SpreadVerdict => {
    for (const property of literal.properties) {
      if (ts.isSpreadAssignment(property)) {
        const inner = classifySpread(property.expression, dom, depth + 1);
        if (inner.kind !== 'ok') return inner;
        continue;
      }
      const name = ts.isPropertyAssignment(property) || ts.isMethodDeclaration(property) || ts.isGetAccessorDeclaration(property) || ts.isSetAccessorDeclaration(property)
        ? property.name
        : undefined;
      if (name === undefined) continue;
      const text = staticPropertyName(ts, checker, name);
      if (text === undefined) {
        if (ts.isComputedPropertyName(name)) return { kind: 'computed', node: name };
        continue;
      }
      if (text.toLowerCase() === attribute.toLowerCase()) return { kind: 'raw', node: name };
    }
    return { kind: 'ok' };
  };

  const classifySpread = (
    expression: import('typescript').Expression,
    dom: boolean,
    depth = 0,
  ): SpreadVerdict => {
    if (depth > 4) return dom ? { kind: 'opaque', node: expression } : { kind: 'ok' };
    const node = unwrapExpression(ts, expression);
    if (ts.isCallExpression(node) && isForwardHelperSymbol(ts, checker, node.expression)) {
      // Only `omitTestIdAttribute(props)` is the verified form: the adapter
      // writes the lane's strip decision into THAT call. An explicit attribute
      // or strip argument is the caller's own and is never rewritten, so it
      // would keep the attribute in a production build - refuse it on a DOM
      // element instead of trusting an argument the build does not control.
      //
      // The form is matched against what the TRANSFORMER rewrites, condition
      // for condition: a call it skips (`omitTestIdAttribute?.(props)`) keeps
      // the runtime default, which cannot see the build lane in a browser
      // bundle and therefore forwards the very attribute it exists to remove.
      // Accepting a shape the transform leaves alone is how an optional call
      // shipped `data-testid` into production.
      const rewritable =
        !node.questionDotToken &&
        node.arguments.length === 1 &&
        !ts.isSpreadElement(node.arguments[0]);
      if (rewritable) return { kind: 'ok' };
      if (!dom) return { kind: 'ok' };
      return node.questionDotToken ? { kind: 'optional', node } : { kind: 'helper', node };
    }
    if (ts.isObjectLiteralExpression(node)) return classifyLiteral(node, dom, depth);
    const resolved = objectLiteralOf(node);
    if (resolved) {
      const literal = classifyLiteral(resolved.literal, dom, depth);
      if (literal.kind !== 'ok') return literal;
      // The literal is only the STARTING value: a write after the declaration
      // (through the binding or any alias of it) decides what renders.
      const owner = resolved.declarations[0];
      if (owner) {
        // Macro mode refuses an object that leaves the analyzer's sight: a call
        // that receives it, or a mutator whose key cannot be read, writes a key
        // this module never spells, and no artifact scan can see a name built
        // at render time.
        const mutation = findSpreadMutation(ts, checker, sourceFile, owner, attribute, { calls: true });
        if (mutation) return { kind: mutation.kind, node: mutation.node };
      }
      return { kind: 'ok' };
    }
    return dom ? { kind: 'opaque', node } : { kind: 'ok' };
  };

  const reportSpread = (verdict: SpreadVerdict): void => {
    if (verdict.kind === 'raw') {
      error(
        'RAW_ATTRIBUTE',
        verdict.node,
        `a spread on this element statically carries ${JSON.stringify(verdict.node.getText(sourceFile))}, the test ID attribute, and macro mode refuses it in any case spelling ('${attribute.toUpperCase()}' included) because the HTML parser lowercases attribute names; remove the key from the spread object, or forward it through omitTestIdAttribute(props)`,
      );
      return;
    }
    if (verdict.kind === 'computed') {
      error(
        'RAW_ATTRIBUTE',
        verdict.node,
        `the key of ${JSON.stringify(verdict.node.getText(sourceFile))} inside a JSX spread is computed at runtime, so macro mode cannot exclude ${attribute} from this spread; pass a statically named object, or strip the reserved key with {...omitTestIdAttribute(props)}`,
      );
      return;
    }
    if (verdict.kind === 'helper') {
      error(
        'UNSAFE_SPREAD',
        verdict.node,
        `only the one-argument form {...omitTestIdAttribute(props)} is verified: the adapter forces the lane's strip decision into THAT call. This call passes an explicit attribute or strip argument, which the build does not rewrite, so it can keep ${JSON.stringify(attribute)} in production; pass the props as the single argument and let the adapter decide the lane`,
      );
      return;
    }
    if (verdict.kind === 'optional') {
      error(
        'UNSAFE_SPREAD',
        verdict.node,
        `an optional call ${JSON.stringify(verdict.node.getText(sourceFile))} is never rewritten to the lane's strip decision, so in a production build its runtime default (which cannot see the build lane in a browser bundle) forwards ${JSON.stringify(attribute)} instead of removing it; call the helper directly: {...omitTestIdAttribute(props)}`,
      );
      return;
    }
    if (verdict.kind === 'written') {
      error(
        'UNSAFE_SPREAD',
        verdict.node,
        `${JSON.stringify(verdict.node.getText(sourceFile))} writes into an object this spread reads after its declaration, under a key the analysis cannot exclude, so the literal the object started as is not what the element renders; build the object whole, or strip the reserved key with {...omitTestIdAttribute(props)}`,
      );
      return;
    }
    if (verdict.kind === 'opaque') {
      error(
        'UNSAFE_SPREAD',
        verdict.node,
        `an opaque spread here can carry ${JSON.stringify(attribute)} under a runtime-computed key, and macro mode cannot exclude it (HTML lowercases attribute names, so binding out one case variant is not enough); enumerate the props explicitly ({...{ id: props.id }}), strip the reserved key with the verified helper ({...omitTestIdAttribute(props)} - the adapter forces it to remove the attribute in production), or forward through a component`,
      );
    }
  };

  const handleOpeningElement = (
    opening: import('typescript').JsxOpeningElement | import('typescript').JsxSelfClosingElement,
  ): void => {
    for (const property of opening.attributes.properties) {
      if (ts.isJsxAttribute(property)) {
        const text = ts.isIdentifier(property.name) ? property.name.text : staticPropertyName(ts, checker, property.name);
        if (text !== undefined && text.toLowerCase() === attribute.toLowerCase()) {
          error(
            'RAW_ATTRIBUTE',
            property,
            `an explicit ${JSON.stringify(text)} in JSX is not allowed in macro mode (the name is compared the way the HTML parser compares it, so '${attribute.toUpperCase()}' counts too); use the reserved stamp instead: {...${TEST_ID_MACRO_NAME}("<path>")} as the last spread on this element`,
          );
        }
      }
    }
    const stampSpreads: import('typescript').JsxSpreadAttribute[] = [];
    for (const property of opening.attributes.properties) {
      if (!ts.isJsxSpreadAttribute(property)) continue;
      const expression = unwrapParens(ts, property.expression);
      if (ts.isCallExpression(expression) && ts.isIdentifier(expression.expression) && expression.expression.text === TEST_ID_MACRO_NAME) {
        stampSpreads.push(property);
      }
    }
    if (stampSpreads.length > 1) {
      error('MACRO_MULTIPLE', opening, `at most one ${TEST_ID_MACRO_NAME} stamp is allowed per element, found ${stampSpreads.length}`);
    }
    // In production the stamp is gone, so any other spread on the element is
    // the only thing that could still write the attribute: on a DOM element it
    // must be readable key by key or be the verified helper (see
    // classifySpread); on a component only a key the analysis CAN read is
    // refused, because opaque forwarding there lands on the component's own DOM
    // element, which this rule covers when that element is reached.
    const dom = isDomTag(ts, opening.tagName);
    for (const property of opening.attributes.properties) {
      if (!ts.isJsxSpreadAttribute(property) || stampSpreads.includes(property)) continue;
      reportSpread(classifySpread(property.expression, dom));
    }
    for (const spread of stampSpreads.slice(0, 1)) {
      const expression = unwrapParens(ts, spread.expression) as import('typescript').CallExpression;
      const callee = expression.expression as import('typescript').Identifier;
      nodes.push({ call: expression, callee, spread });
      validateStampCall(expression, spread, opening);
    }
  };

  const handleMacroIdent = (ident: import('typescript').Identifier): void => {
    const call = macroCallOf(ts, ident);
    if (call) {
      if (!stampSpreadOf(ts, call)) {
        error(
          'MACRO_CALL_POSITION',
          call,
          `a ${TEST_ID_MACRO_NAME}(...) call is only supported as the direct JSX spread on a DOM element: {...${TEST_ID_MACRO_NAME}("path")}; this call is in another position`,
        );
      }
      // Valid stamp spreads are validated by handleOpeningElement.
      return;
    }
    if (isBindingName(ts, ident)) {
      error(
        'MACRO_SHADOWED',
        ident,
        `"${TEST_ID_MACRO_NAME}" is a reserved macro name in macro mode and must not be bound (import, declaration, parameter); remove the local binding so the stamp resolves to the macro`,
      );
      return;
    }
    error(
      'MACRO_ALIAS',
      ident,
      `"${TEST_ID_MACRO_NAME}" is reserved in macro mode and may only be called directly in a JSX spread position; aliasing it or using it as a value is not allowed`,
    );
  };

  const walk = (node: Node): void => {
    if (ts.isIdentifier(node) && node.text === TEST_ID_MACRO_NAME) handleMacroIdent(node);
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) handleOpeningElement(node);
    ts.forEachChild(node, walk);
  };
  walk(sourceFile);

  return { stamps, diagnostics, nodes };
}

/**
 * Collapses records that describe the SAME declaration site. A file that two
 * referenced tsconfigs both include is analyzed twice (each subproject has its
 * own resolution context), but it declares its stamps once — reporting it as a
 * duplicate path with two identical locations would be a false positive.
 */
export function dedupeStamps(stamps: readonly StampRecord[]): StampRecord[] {
  const seen = new Set<string>();
  const unique: StampRecord[] = [];
  for (const stamp of stamps) {
    const key = `${stamp.path}|${stamp.location}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(stamp);
  }
  return unique;
}

/**
 * Cross-stamp validation: one semantic path may be declared in exactly one
 * place in the whole project (even in mutually exclusive branches), and a path
 * must not be both a stamp and a branch of another stamp.
 */
export function validateStamps(stamps: readonly StampRecord[]): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const byPath = new Map<string, StampRecord>();
  for (const stamp of stamps) {
    const previous = byPath.get(stamp.path);
    if (previous) {
      diagnostics.push({
        code: 'DUPLICATE_PATH',
        location: stamp.location,
        message: `the semantic path "${stamp.path}" is declared more than once in the project; one path has exactly one declaration site`,
        related: previous.location,
      });
    } else {
      byPath.set(stamp.path, stamp);
    }
  }
  for (const stamp of stamps) {
    const segments = stamp.path.split('.');
    for (let i = 1; i < segments.length; i++) {
      const parent = byPath.get(segments.slice(0, i).join('.'));
      if (parent) {
        diagnostics.push({
          code: 'LEAF_AND_GROUP',
          location: stamp.location,
          message: `the path "${stamp.path}" conflicts with "${parent.path}": a leaf and a branch cannot both be declared (like watchlist and watchlist.row)`,
          related: parent.location,
        });
      }
    }
  }
  return diagnostics;
}
