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
    if (ts.isIdentifier(inner) && checker) {
      const symbol = checker.getSymbolAtLocation(inner);
      const declaration = symbol?.declarations?.[0] ?? symbol?.valueDeclaration;
      if (declaration && ts.isVariableDeclaration(declaration) && declaration.initializer) {
        const init = unwrapParens(ts, declaration.initializer);
        if (ts.isStringLiteral(init) || ts.isNumericLiteral(init)) return init.text;
      }
    }
    return undefined;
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

/** The element-access key when it is statically known (a literal or a const bound to one). */
const staticElementKey = (
  ts: TsApi,
  checker: TypeChecker | undefined,
  expression: import('typescript').Expression,
): string | undefined => {
  const inner = unwrapExpression(ts, expression);
  if (ts.isStringLiteral(inner) || ts.isNumericLiteral(inner)) return inner.text;
  if (ts.isIdentifier(inner) && checker) {
    const symbol = checker.getSymbolAtLocation(inner);
    const declaration = symbol?.declarations?.[0] ?? symbol?.valueDeclaration;
    if (declaration && ts.isVariableDeclaration(declaration) && declaration.initializer) {
      const init = unwrapExpression(ts, declaration.initializer);
      if (ts.isStringLiteral(init) || ts.isNumericLiteral(init)) return init.text;
    }
  }
  return undefined;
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

/**
 * A write into a spread object after its declaration: a direct property write,
 * a write through an alias, `delete`, `Object.assign`/`defineProperty` or a
 * `Reflect` mutator. A statically named non-attribute key cannot introduce the
 * policed attribute; a key computed at runtime (or an assign/defineProperties
 * whose source is opaque) can, so it is refused. The object literal a spread
 * starts as is not what the element renders once anything writes into it.
 */
export const findSpreadMutation = (
  ts: TsApi,
  checker: TypeChecker | undefined,
  sourceFile: SourceFile,
  declaration: Node,
  attribute: string,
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
      if (mutators.includes(callee) && targetIsObject(node.arguments[0])) {
        if (callee === 'Object.defineProperties' || node.arguments.length < 2) found = { kind: 'written', node };
        else judge(staticElementKey(ts, checker, node.arguments[1]), node.arguments[1]);
      }
      if (callee === 'Object.assign' && targetIsObject(node.arguments[0])) {
        found = { kind: 'written', node };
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
      // includes it), so the symbol cannot be resolved. A name declared exactly
      // ONCE in the file is unambiguous: read its literal (and the writes that
      // follow) the same way. A repeated name stays opaque - refusing is safe,
      // guessing is not.
      const candidates: import('typescript').VariableDeclaration[] = [];
      const scan = (node: Node): void => {
        if (
          ts.isVariableDeclaration(node) &&
          ts.isIdentifier(node.name) &&
          node.name.text === inner.text &&
          ts.isVariableDeclarationList(node.parent) &&
          (node.parent.flags & ts.NodeFlags.Const) !== 0 &&
          node.initializer
        ) {
          candidates.push(node);
        }
        ts.forEachChild(node, scan);
      };
      scan(sourceFile);
      if (candidates.length !== 1) return undefined;
      const only = candidates[0];
      const resolved = objectLiteralOf(only.initializer!, depth + 1);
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
      const supported = node.arguments.length === 1 && !ts.isSpreadElement(node.arguments[0]);
      if (supported) return { kind: 'ok' };
      return dom ? { kind: 'helper', node } : { kind: 'ok' };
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
        const mutation = findSpreadMutation(ts, checker, sourceFile, owner, attribute);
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
