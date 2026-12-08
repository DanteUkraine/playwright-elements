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
 * How deep one expression is followed before the answer becomes "unknown".
 * Every chain longer than this is reported as possibly-the-object, never as
 * "nothing there": a silent empty answer is what let a write seven members down
 * reach the spread unnoticed. The cap only bounds the walk, it never concludes
 * that a chain is safe.
 */
const MAX_REACH_DEPTH = 16;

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

/**
 * A value that cannot hold the reserved attribute: a string, number, boolean,
 * nullish, enum or never - alone or as a union of those. `any`/`unknown` are NOT
 * primitive here: they can be an object.
 */
const isPrimitiveValue = (ts: TsApi, type: Type): boolean => {
  if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return false;
  const parts = (type as unknown as { types?: Type[] }).types ?? [type];
  return parts.every(
    (part) =>
      (part.flags &
        (ts.TypeFlags.String |
          ts.TypeFlags.StringLiteral |
          ts.TypeFlags.Number |
          ts.TypeFlags.NumberLiteral |
          ts.TypeFlags.Boolean |
          ts.TypeFlags.BooleanLiteral |
          ts.TypeFlags.Enum |
          ts.TypeFlags.EnumLiteral |
          ts.TypeFlags.Null |
          ts.TypeFlags.Undefined |
          ts.TypeFlags.Void |
          ts.TypeFlags.Never)) !==
      0,
  );
};

/** A write that can put the policed attribute into an object a spread reads. */
export interface SpreadMutation {
  /** `raw` names the attribute; `written` cannot be excluded at all. */
  readonly kind: 'raw' | 'written';
  readonly node: Node;
}

/**
 * A BINDING identity, not a name: the symbol when a checker resolves the
 * reference, the name only when there is no program behind the module. Matching
 * by text made a local `const props` in another function look like the object
 * the element spreads, so a write that never touched the spread refused it; a
 * resolved symbol compares the binding itself. The `name:` prefix keeps an
 * unresolved reference from ever equalling a symbol.
 */
type BindingKey = unknown;

/**
 * What an expression is, as far as a write can reach the spread object:
 * `self` — it evaluates to that very object; `holds` — it is a container (an
 * object/array literal, or a binding of one) that stores, under the named
 * members, the reach of THAT member. The member's reach is kept, not just its
 * name: `const holder = { inner: { props } }` stores a container in `inner`, so
 * `holder.inner` is a container too and `holder.inner.props` is the object.
 */
interface Reach {
  readonly self?: true;
  /**
   * The walk ran out of room, so this may be ANYTHING - the object included.
   * It is not `self`: claiming the expression IS the object turned a deep
   * container literal into the object itself, and every member read through it
   * then answered "undefined". A write target that is unknown is judged (it may
   * be the object); a declaration that is unknown stays unknown.
   */
  readonly unknown?: true;
  readonly holds?: Holds;
}

/**
 * What a container stores.
 *
 * `named` holds the members whose name the analysis can spell. `unnamed` holds
 * the VALUES of members whose name it cannot (`{ [slot]: props }`): a read with
 * a runtime-computed name may hit one of them, and so may a read with a spelled
 * name, because `slot` can evaluate to exactly that name. An unknown NAME says
 * where to look; an unknown VALUE (`opaque`) says the container may hold
 * anything. Only the second makes every read unprovable - collapsing both into
 * one flag lost the nested member `{ [slot]: { props } }` stores, and refused
 * every dictionary read at a computed key whose value was plain data.
 *
 * `opaque` marks a member set the analysis cannot bound at all: a union of
 * containers that stores itself past the depth cap, or a spread of one. Every
 * read of an opaque container can be the object.
 */
interface Holds {
  readonly named: Map<string, Reach>;
  readonly unnamed: Reach[];
  opaque: boolean;
}

const holdsOf = (named: Map<string, Reach> = new Map(), unnamed: Reach[] = [], opaque = false): Holds => ({
  named,
  unnamed,
  opaque,
});

/**
 * The member `name` denotes. A name the analysis cannot read may be ANY named
 * member, so the read is their union; an unnamed member can sit under any name,
 * so it joins every read; an opaque set cannot be bounded at all, so the read is
 * `unknown` - it may be the object, or anything else.
 */
const readMember = (holds: Holds, name: string | undefined): Reach => {
  // An unbounded member set stores anything under any name.
  if (holds.opaque) return { unknown: true };
  const parts: Reach[] = [];
  if (name === undefined) parts.push(...holds.named.values());
  else {
    const named = holds.named.get(name);
    if (named) parts.push(named);
  }
  parts.push(...holds.unnamed);
  return parts.reduce<Reach>((left, right) => unionOf(left, right), {});
};

/** The bindings a write can reach the spread object through. */
interface ReferenceModel {
  readonly self: Set<BindingKey>;
  readonly holds: Map<BindingKey, Holds>;
  /** Bindings whose value the walk could not read: any member of them is open. */
  readonly unknown: Set<BindingKey>;
  /**
   * `const alias = holder` names the SAME container. Copying the container's
   * member map gave the alias a map of its own, so `alias.attrs = props` was
   * recorded on the copy and `holder.attrs[key] = …` read the original empty
   * member: the write reached the object and the analysis never saw it.
   */
  readonly sameAs: Map<BindingKey, BindingKey>;
}

/** The binding an alias finally names, following `const a = b` chains. */
const aliasTargetOf = (model: ReferenceModel, key: BindingKey): BindingKey => {
  const seen = new Set<BindingKey>();
  let current = key;
  while (!seen.has(current)) {
    seen.add(current);
    const next = model.sameAs.get(current);
    if (next === undefined) return current;
    current = next;
  }
  return current;
};

interface ReachContext {
  readonly ts: TsApi;
  readonly checker: TypeChecker | undefined;
  readonly model: ReferenceModel;
}

const bindingKeyOf = (
  ts: TsApi,
  checker: TypeChecker | undefined,
  ident: import('typescript').Identifier,
): BindingKey => {
  if (checker) {
    // In `{ props }` the name is the SHORTHAND PROPERTY's symbol, not the
    // variable's: the container stores the variable, so that is the identity
    // a write has to match.
    const parent = ident.parent;
    const shorthand =
      parent && ts.isShorthandPropertyAssignment(parent) && parent.name === ident
        ? checker.getShorthandAssignmentValueSymbol(parent)
        : undefined;
    const symbol = shorthand ?? checker.getSymbolAtLocation(ident);
    if (symbol) return symbol;
  }
  return `name:${ident.text}`;
};

/**
 * The expressions a function RETURNS, without descending into a nested function
 * (a getter that returns `props` is the member's value; a callback inside it is
 * not).
 */
const returnedExpressionsOf = (
  ts: TsApi,
  fn: import('typescript').FunctionLikeDeclaration,
): import('typescript').Expression[] => {
  const found: import('typescript').Expression[] = [];
  const visit = (node: Node): void => {
    if (node !== fn && isFunctionLike(ts, node)) return;
    if (ts.isReturnStatement(node) && node.expression) found.push(node.expression);
    ts.forEachChild(node, visit);
  };
  if (fn.body) visit(fn.body);
  return found;
};

/**
 * What a rest element collects. An OBJECT rest drops the members the pattern
 * names and keeps the references it does not; an ARRAY rest drops the prefix
 * and RENUMBERS the window it keeps, because `tail[0]` is the element at the
 * rest's own position - not the element at index 0.
 */
const shiftedHolds = (holds: Holds, from: number): Holds => {
  const named = new Map<string, Reach>();
  for (const [name, reach] of holds.named) {
    if (!/^\d+$/.test(name)) {
      named.set(name, reach);
      continue;
    }
    const index = Number(name);
    if (index >= from) named.set(String(index - from), reach);
  }
  return holdsOf(named, [...holds.unnamed], holds.opaque);
};

const restOfPattern = (
  ts: TsApi,
  checker: TypeChecker | undefined,
  element: import('typescript').BindingElement,
  holds: Holds,
): Holds => {
  const parent = element.parent;
  if (!ts.isArrayBindingPattern(parent)) {
    const excluded = new Set<string>();
    for (const other of parent.elements) {
      if (!ts.isBindingElement(other) || other === element) continue;
      const key = other.propertyName ?? other.name;
      const name =
        ts.isIdentifier(key) || ts.isStringLiteralLike(key) || ts.isNumericLiteral(key)
          ? staticPropertyName(ts, checker, key)
          : undefined;
      if (name !== undefined) excluded.add(name);
    }
    const named = new Map<string, Reach>();
    for (const [name, reach] of holds.named) if (!excluded.has(name)) named.set(name, reach);
    return holdsOf(named, [...holds.unnamed], holds.opaque);
  }
  const index = parent.elements.indexOf(element);
  return shiftedHolds(holds, index < 0 ? 0 : index);
};

/**
 * True when a destructured member may be `undefined`, so its pattern default
 * can run: the container does not carry the name at all, the member stores
 * nothing the walk can follow (an explicit `undefined`), or the container's
 * member set is unbounded (`opaque`/`unknown`).
 */
const mayBeUndefined = (holds: Holds, name: string | undefined, member: Reach): boolean => {
  if (holds.opaque || name === undefined) return true;
  // Not carried by name: the pattern reads `undefined` (an unnamed member
  // could still be under that name, which is the same answer).
  const stored = holds.named.get(name);
  if (stored === undefined) return true;
  if (stored.unknown === true) return true;
  // A stored member the walk could not read (`{}`) may be any value - an
  // explicit `undefined` included.
  return member.self !== true && member.holds === undefined;
};

/**
 * The object a write reaches through `expression`.
 *
 * A container is not the object, so a write THROUGH the container itself
 * (`holder.other = 1`) mutates nothing the element spreads; a write into the
 * member that stores the object (`holder.props[key] = v`) does, and
 * `holder.props` therefore resolves to `self`. A member of the object itself is
 * a value INSIDE it, never the object, so `props.title` resolves to nothing.
 */
const reachOf = (
  context: ReachContext,
  expression: import('typescript').Expression | undefined,
  depth = 0,
  /**
   * The container `this` denotes inside a getter of an object literal:
   * `{ attrs: props, get active() { return this.attrs } }` hands over `props`,
   * and without the receiver `this.attrs` read as nothing at all.
   */
  self?: Holds,
): Reach => {
  if (!expression) return {};
  // Exhausting the cap is UNCERTAINTY, not an empty answer: the chain goes on
  // past what this walk read, and returning "nothing" dropped the link to the
  // spread object (`page.layout.…attrs.props[key] = v` was invisible seven
  // members down). `unknown` is the top of the lattice - it may be the object,
  // a container, or plain data - and it can only make the analysis stricter.
  if (depth > MAX_REACH_DEPTH) return { unknown: true };
  const { ts, checker, model } = context;
  const inner = unwrapExpression(ts, expression);
  if (inner.kind === ts.SyntaxKind.ThisKeyword) return self ? { holds: self } : {};
  if (ts.isIdentifier(inner)) {
    // An alias names the container it was bound to, so the read is the read of
    // that binding.
    const key = aliasTargetOf(model, bindingKeyOf(ts, checker, inner));
    // An unreadable binding is the top of the lattice: nothing below it can be
    // excluded, so every member read through it stays open.
    if (model.unknown.has(key)) return { unknown: true };
    const self = model.self.has(key);
    const holds = model.holds.get(key);
    // A binding can be both (`const alias = flag ? props : { props }`): the
    // reads below then still have a container to look the member up in.
    if (holds === undefined) return self ? { self: true } : {};
    return self ? { self: true, holds } : { holds };
  }
  if (ts.isPropertyAccessExpression(inner) || ts.isElementAccessExpression(inner)) {
    const base = reachOf(context, inner.expression, depth + 1, self);
    // A member of something unreadable is unreadable too.
    if (base.unknown) return { unknown: true };
    // `base.self` alone means the expression IS the object, and a member of the
    // object is a value inside it, never the object. A reach that is both (a
    // conditional whose branches disagree) still stores members, so the member
    // is read through `holds`.
    if (!base.holds) return {};
    const name = ts.isPropertyAccessExpression(inner)
      ? inner.name.text
      : staticElementKey(ts, checker, inner.argumentExpression);
    // An unnamed member of a container could be the object; a named one only
    // when that member stores it - directly, or inside a nested container, which
    // is why the member's own reach is what comes back. `readMember` answers for
    // both, and keeps an unknown NAME (a union of what is stored) apart from an
    // unbounded VALUE (the object).
    return readMember(base.holds, name);
  }
  if (ts.isObjectLiteralExpression(inner)) {
    // The container exists BEFORE its members are read, so a getter can resolve
    // `this` to it: `{ attrs: props, get active() { return this.attrs } }`.
    const holds = holdsOf();
    const named = holds.named;
    const unnamed = holds.unnamed;
    for (const property of inner.properties) {
      if (ts.isSpreadAssignment(property)) {
        // `{...props}` copies the object's VALUES, not the object itself: only
        // a container spread carries a reference on.
        const spread = reachOf(context, property.expression, depth + 1);
        if (!spread.holds) continue;
        for (const [name, reach] of spread.holds.named) named.set(name, reach);
        unnamed.push(...spread.holds.unnamed);
        holds.opaque = holds.opaque || spread.holds.opaque;
        continue;
      }
      if (ts.isGetAccessorDeclaration(property)) {
        // A getter hands over the value it RETURNS: `{ get attrs() { return
        // props } }` stores props under `attrs`, so a write through
        // `holder.attrs[key]` reaches the spread object. Every return joins the
        // union - the getter may take either branch.
        let returned: Reach = {};
        for (const expression of returnedExpressionsOf(ts, property)) {
          returned = unionOf(returned, reachOf(context, expression, depth + 1, holds));
        }
        if (!returned.self && !returned.holds && !returned.unknown) continue;
        const getterName = staticPropertyName(ts, checker, property.name);
        if (getterName === undefined) unnamed.push(returned);
        else named.set(getterName, returned);
        continue;
      }
      const value = ts.isPropertyAssignment(property)
        ? property.initializer
        : ts.isShorthandPropertyAssignment(property)
          ? property.name
          : undefined;
      if (!value) continue;
      const reach = reachOf(context, value, depth + 1);
      if (!reach.self && !reach.holds && !reach.unknown) continue;
      const name = staticPropertyName(ts, checker, property.name);
      if (name === undefined) {
        // A member whose NAME is computed at runtime (`{ [slot]: props }`)
        // stores its value under any key. The VALUE is still known, so it is
        // kept as an unnamed member: collapsing the container to "unknowable"
        // lost the nested member `holder[slot].props[key] = v` writes through.
        unnamed.push(reach);
        continue;
      }
      named.set(name, reach);
    }
    // An object literal is a container even when it stores nothing the analysis
    // can follow: `{ inner: { props: {} } }` has to keep its shape, otherwise a
    // later `holder.inner.props = props` has no member to be recorded in.
    return { holds };
  }
  if (ts.isArrayLiteralExpression(inner)) {
    const named = new Map<string, Reach>();
    const unnamed: Reach[] = [];
    let opaque = false;
    let shifted = false;
    inner.elements.forEach((element, index) => {
      if (ts.isSpreadElement(element)) {
        // A spread copies the container's MEMBERS into this array: `[1, ...tail]`
        // makes tail's elements this array's elements, at positions the shift
        // moves one on. An array spread of the object itself (`[...props]`)
        // copies its VALUES, so it carries no reference.
        const spread = reachOf(context, element.expression, depth + 1);
        shifted = true;
        // An unreadable element set makes every position in this array open.
        if (spread.unknown || !spread.holds) {
          opaque = spread.unknown === true;
          return;
        }
        if (spread.holds.opaque) {
          opaque = true;
          return;
        }
        unnamed.push(...spread.holds.named.values(), ...spread.holds.unnamed);
        return;
      }
      const reach = reachOf(context, element, depth + 1);
      if (!reach.self && !reach.holds && !reach.unknown) return;
      if (shifted) unnamed.push(reach);
      else named.set(String(index), reach);
    });
    return { holds: holdsOf(named, unnamed, opaque) };
  }
  // A conditional (or `??`/`||`/`&&`) evaluates to ONE of its branches: every
  // branch can be the value the element spreads, so the reach is their union.
  // Returning the first branch that had one lost the other - `left ? { first:
  // props } : { second: props }` kept `first` and a write through `second`
  // reached the object unseen.
  if (ts.isConditionalExpression(inner)) {
    return unionOf(
      reachOf(context, inner.whenTrue, depth + 1, self),
      reachOf(context, inner.whenFalse, depth + 1, self),
    );
  }
  if (
    ts.isBinaryExpression(inner) &&
    (inner.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
      inner.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
      inner.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken)
  ) {
    return unionOf(
      reachOf(context, inner.left, depth + 1, self),
      reachOf(context, inner.right, depth + 1, self),
    );
  }
  return {};
};

/**
 * The union of what two alternatives can be. Both keep their members, so a read
 * through either branch resolves.
 */
function unionReach(left: Reach, right: Reach, seen: Map<unknown, Set<unknown>>, depth: number): Reach {
  if (!left.self && !left.holds && !left.unknown) return right;
  if (!right.self && !right.holds && !right.unknown) return left;
  // "Anything" absorbs both the object and the containers: the union of an open
  // branch with a known one is still open.
  if (left.unknown === true || right.unknown === true) return { unknown: true };
  const self = left.self === true || right.self === true;
  const holds = unionHolds(left.holds, right.holds, seen, depth);
  const selfPart = self ? { self: true as const } : {};
  return holds === undefined ? selfPart : { ...selfPart, holds };
}

/** `unionReach` from a call site that starts the comparison. */
const unionOf = (left: Reach, right: Reach): Reach => unionReach(left, right, new Map(), 0);

/**
 * The members either container stores. A name only one of them stores keeps
 * that reach: the other branch's absent member is `undefined`, which can never
 * be the object. An unnamed member keeps its reach too - either branch may hold
 * it under the key a later read computes.
 */
function unionHolds(
  left: Holds | undefined,
  right: Holds | undefined,
  seen: Map<unknown, Set<unknown>>,
  depth: number,
): Holds | undefined {
  if (left === undefined) return right;
  if (right === undefined) return left;
  if (left === right) return left;
  // Two containers that store each other have no finite union: the top of the
  // lattice is the honest answer, and a member read then resolves to the object.
  if (depth > MAX_REACH_DEPTH || left.opaque || right.opaque) return holdsOf(new Map(), [], true);
  const known = seen.get(left);
  if (known?.has(right)) return holdsOf(new Map(), [], true);
  if (known) known.add(right);
  else seen.set(left, new Set([right]));
  const named = new Map(left.named);
  for (const [name, reach] of right.named) {
    const already = named.get(name);
    named.set(name, already === undefined ? reach : unionReach(already, reach, seen, depth + 1));
  }
  const unnamed = [...left.unnamed];
  for (const reach of right.unnamed) {
    if (!unnamed.some((knownReach) => sameReach(knownReach, reach))) unnamed.push(reach);
  }
  return holdsOf(named, unnamed);
}

/**
 * Structural equality of two reaches, for the fixed-point compare. The model can
 * hold a cycle (`holder.self = holder` stores the container in its own member
 * map), so a plain recursion over the shape never terminates; a pair already
 * under comparison is assumed equal, which for a cycle is exactly what "the
 * model already says this" means. A structure deeper than the cap is reported
 * as UNEQUAL, so an unreadable shape can only make the model grow, never hide a
 * member.
 */
const sameReach = (left: Reach, right: Reach, seen: Map<unknown, Set<unknown>> = new Map(), depth = 0): boolean => {
  if (left === right) return true;
  if ((left.unknown === true) !== (right.unknown === true)) return false;
  if ((left.self === true) !== (right.self === true)) return false;
  if (left.holds === undefined || right.holds === undefined) return left.holds === right.holds;
  return sameHolds(left.holds, right.holds, seen, depth);
};

const sameHolds = (
  left: Holds,
  right: Holds,
  seen: Map<unknown, Set<unknown>> = new Map(),
  depth = 0,
): boolean => {
  if (left === right) return true;
  if (left.opaque !== right.opaque) return false;
  if (left.named.size !== right.named.size) return false;
  if (left.unnamed.length !== right.unnamed.length) return false;
  if (depth > MAX_REACH_DEPTH) return false;
  const known = seen.get(left);
  if (known?.has(right)) return true;
  if (known) known.add(right);
  else seen.set(left, new Set([right]));
  for (const [name, reach] of left.named) {
    const other = right.named.get(name);
    if (other === undefined || !sameReach(reach, other, seen, depth + 1)) return false;
  }
  // A union appends in the order its branches were walked, so the same set can
  // arrive in another order: compare every member against an equal one.
  return left.unnamed.every((reach) => right.unnamed.some((other) => sameReach(reach, other, seen, depth + 1)));
};

/**
 * True when a container can still hand the object to code that receives it:
 * under a member the analysis names, or under any member when it cannot name
 * them all. An empty literal stores nothing, so it reaches nothing.
 */
const carriesObject = (reach: Reach, seen: Set<unknown> = new Set()): boolean => {
  if (reach.self === true || reach.unknown === true) return true;
  const holds = reach.holds;
  if (!holds) return false;
  if (holds.opaque) return true;
  if (seen.has(holds)) return false;
  seen.add(holds);
  for (const member of holds.named.values()) if (carriesObject(member, seen)) return true;
  for (const member of holds.unnamed) if (carriesObject(member, seen)) return true;
  return false;
};

/**
 * Copies every member of `source` the map does not already store into `target`;
 * true when it learned something. Merging, not replacing, is what keeps a
 * member recorded through a nested assignment (`holder.inner.props = props`)
 * when a later pass re-reads the declaration that owns the literal.
 */
const mergeInto = (target: Holds, source: Holds): boolean => {
  let changed = false;
  if (source.opaque && !target.opaque) {
    target.opaque = true;
    changed = true;
  }
  for (const [name, reach] of source.named) {
    const known = target.named.get(name);
    if (known === undefined) {
      target.named.set(name, reach);
      changed = true;
      continue;
    }
    const merged = unionOf(known, reach);
    if (sameReach(known, merged)) continue;
    target.named.set(name, merged);
    changed = true;
  }
  for (const reach of source.unnamed) {
    if (target.unnamed.some((known) => sameReach(known, reach))) continue;
    target.unnamed.push(reach);
    changed = true;
  }
  return changed;
};

/**
 * Every binding a write can reach the spread object through: its own binding,
 * every alias (`const alias = props`, `alias = props`), every container that
 * stores it (`const holder = { props }`, `const args = [props, key]`, however
 * deeply nested) and the members of those containers (`holder.inner.props`).
 * Followed to a fixed point, because a container of a container holds the
 * object too. A container may store itself (`holder.self = holder`): the model
 * records that reference and every comparison over the shape is cycle-safe, so
 * the walk terminates.
 */
const referenceModelOf = (
  ts: TsApi,
  checker: TypeChecker | undefined,
  sourceFile: SourceFile,
  declaration: Node,
): ReferenceModel => {
  const model: ReferenceModel = { self: new Set(), holds: new Map(), unknown: new Set(), sameAs: new Map() };
  const own = (declaration as { name?: Node }).name;
  // The object itself, by its own binding. An unresolved name still gets a key
  // of its own (`name:props`), which can only make the analysis stricter.
  if (own && ts.isIdentifier(own)) model.self.add(bindingKeyOf(ts, checker, own));
  const context: ReachContext = { ts, checker, model };
  /** Records what `key` now denotes; true when the model learned something. */
  const record = (key: BindingKey, reach: Reach): boolean => {
    // An alias and the binding it names are one entry: `alias.attrs = props`
    // has to be visible through `holder.attrs`, so both resolve to the same key.
    key = aliasTargetOf(model, key);
    let changed = false;
    if (reach.unknown === true) {
      if (model.unknown.has(key)) return false;
      model.unknown.add(key);
      return true;
    }
    if (reach.self === true && !model.self.has(key)) {
      model.self.add(key);
      changed = true;
    }
    if (reach.holds === undefined) return changed;
    const known = model.holds.get(key);
    if (known === undefined) {
      // The binding is that container, so it gets the SAME member map: an
      // alias (`const alias = holder`, `alias = holder`, `const alias =
      // state.holder`) must see a member stored through the other name. A copy
      // made `alias.attrs = props` land on the copy while `holder.attrs[key]`
      // read the original empty member.
      model.holds.set(key, reach.holds);
      return true;
    }
    return mergeInto(known, reach.holds) || changed;
  };
  /**
   * Binds what a declaration introduces. An identifier takes the whole reach.
   * A PATTERN takes one member per bound name (`const { props: target } =
   * holder`, `const [first] = args`): only identifiers were followed, so a
   * destructured name lost the member it picks and a write through it reached
   * the spread unseen. A rest element collects every member the names do not -
   * a container this walk cannot shape - so it proves nothing either way.
   */
  const bindDeclaration = (name: Node, initializer: import('typescript').Expression): void => {
    const reach = reachOf(context, initializer);
    if (ts.isIdentifier(name)) {
      const target = bindingKeyOf(ts, checker, name);
      // `const alias = holder` does not copy the container: the alias names the
      // same object, so a member stored through either is stored for both.
      const source = unwrapExpression(ts, initializer);
      if (ts.isIdentifier(source)) {
        const origin = bindingKeyOf(ts, checker, source);
        if (origin !== target && model.sameAs.get(target) !== origin) {
          model.sameAs.set(target, origin);
          changed = true;
        }
      }
      if (record(target, reach)) changed = true;
      return;
    }
    /**
     * Binds one name per member. `element` is either a pattern (the target of
     * a nested binding, which binds its own names) or one binding element.
     */
    const bind = (element: Node, value: Reach, depth: number): void => {
      if (depth > MAX_REACH_DEPTH) return;
      if (ts.isObjectBindingPattern(element) || ts.isArrayBindingPattern(element)) {
        for (const child of element.elements) bind(child, value, depth);
        return;
      }
      if (!ts.isBindingElement(element)) return;
      if (element.dotDotDotToken) {
        // `const { title, ...rest } = holder` keeps the members the names do
        // not pick - references included - and drops the ones they do.
        // `const [first, ...tail] = tuple` drops the prefix and renumbers what
        // it keeps, so `tail[0]` is the element after `first`.
        if (!ts.isIdentifier(element.name)) return;
        if (value.unknown || value.holds?.opaque) {
          if (record(bindingKeyOf(ts, checker, element.name), value.unknown ? value : { unknown: true })) changed = true;
        } else if (value.holds) {
          const holds = restOfPattern(ts, checker, element, value.holds);
          if (record(bindingKeyOf(ts, checker, element.name), { holds })) changed = true;
        }
        return;
      }
      if (value.unknown) {
        if (ts.isIdentifier(element.name) && record(bindingKeyOf(ts, checker, element.name), value)) changed = true;
        return;
      }
      if (!value.holds) return;
      let member: Reach = {};
      let memberName: string | undefined;
      if (ts.isObjectBindingPattern(element.parent)) {
        const key = element.propertyName ?? element.name;
        memberName = ts.isIdentifier(key) || ts.isStringLiteralLike(key) || ts.isNumericLiteral(key)
          ? staticPropertyName(ts, checker, key)
          : undefined;
        member = readMember(value.holds, memberName);
      } else if (ts.isArrayBindingPattern(element.parent)) {
        const index = element.parent.elements.indexOf(element as import('typescript').BindingElement);
        if (index < 0) return;
        memberName = String(index);
        member = readMember(value.holds, memberName);
      } else return;
      // A DEFAULT runs only when the member is undefined (`const { attrs = props }`
      // over a source whose `attrs` is always present never binds props), so it
      // joins the value only when the member may be missing or holds nothing.
      if (element.initializer && mayBeUndefined(value.holds, memberName, member)) {
        member = unionOf(member, reachOf(context, element.initializer, depth + 1));
      }
      if (ts.isIdentifier(element.name)) {
        if (record(bindingKeyOf(ts, checker, element.name), member)) changed = true;
      } else {
        bind(element.name, member, depth + 1);
      }
    };
    bind(name, reach, 0);
  };
  /**
   * `({ props: target } = { props })` and `[first, ...tail] = …` hand each
   * target the member it picks, exactly like a declaration pattern: the same
   * member map, the same defaults, the same rest window.
   */
  const bindAssignmentTarget = (target: import('typescript').Expression, value: Reach, depth: number): void => {
    if (depth > MAX_REACH_DEPTH) return;
    const inner = unwrapExpression(ts, target);
    if (ts.isIdentifier(inner)) {
      if (record(bindingKeyOf(ts, checker, inner), value)) changed = true;
      return;
    }
    if (ts.isObjectLiteralExpression(inner) || ts.isArrayLiteralExpression(inner)) {
      bindAssignmentPattern(inner, value, depth + 1);
      return;
    }
    if ((ts.isPropertyAccessExpression(inner) || ts.isElementAccessExpression(inner)) && !inner.questionDotToken) {
      // `({ props: holder.attrs } = …)` stores the object in that member.
      const name = ts.isPropertyAccessExpression(inner)
        ? inner.name.text
        : staticElementKey(ts, checker, inner.argumentExpression);
      const base = reachOf(context, inner.expression, depth + 1);
      if (name !== undefined && base.holds !== undefined && !base.holds.opaque) {
        base.holds.named.set(name, unionOf(base.holds.named.get(name) ?? {}, value));
      }
    }
  };
  const bindAssignmentPattern = (
    pattern: import('typescript').ObjectLiteralExpression | import('typescript').ArrayLiteralExpression,
    value: Reach,
    depth: number,
  ): void => {
    const holds = value.holds;
    if (depth > MAX_REACH_DEPTH || !holds) return;
    if (ts.isObjectLiteralExpression(pattern)) {
      const excluded = new Set<string>();
      for (const property of pattern.properties) {
        if (ts.isSpreadAssignment(property) || !property.name) continue;
        const name = staticPropertyName(ts, checker, property.name);
        if (name !== undefined) excluded.add(name);
      }
      for (const property of pattern.properties) {
        if (ts.isSpreadAssignment(property)) {
          const named = new Map<string, Reach>();
          for (const [name, reach] of holds.named) if (!excluded.has(name)) named.set(name, reach);
          const rest = holdsOf(named, [...holds.unnamed], holds.opaque);
          bindAssignmentTarget(property.expression as import('typescript').Expression, { holds: rest }, depth + 1);
          continue;
        }
        const name = property.name ? staticPropertyName(ts, checker, property.name) : undefined;
        const assigned = ts.isPropertyAssignment(property)
          ? property.initializer
          : ts.isShorthandPropertyAssignment(property)
            ? property.name
            : undefined;
        if (!assigned) continue;
        let member = readMember(holds, name);
        const inner = unwrapExpression(ts, assigned);
        if (ts.isBinaryExpression(inner) && inner.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
          if (mayBeUndefined(holds, name, member)) member = unionOf(member, reachOf(context, inner.right, depth + 1));
          bindAssignmentTarget(inner.left as import('typescript').Expression, member, depth + 1);
          continue;
        }
        bindAssignmentTarget(assigned as import('typescript').Expression, member, depth + 1);
      }
      return;
    }
    pattern.elements.forEach((element, index) => {
      if (ts.isOmittedExpression(element)) return;
      if (ts.isSpreadElement(element)) {
        if (ts.isIdentifier(element.expression)) {
          if (record(bindingKeyOf(ts, checker, element.expression), { holds: shiftedHolds(holds, index) })) changed = true;
        }
        return;
      }
      bindAssignmentTarget(element, readMember(holds, String(index)), depth + 1);
    });
  };
  let changed = false;
  for (let pass = 0; pass < 6; pass++) {
    changed = false;
    const visit = (node: Node): void => {
      if (ts.isVariableDeclaration(node) && node.initializer) {
        bindDeclaration(node.name, node.initializer);
      }
      // `alias = props` hands the object to a binding the declaration list never
      // named: an uninitialized `let alias: typeof props` was invisible, and a
      // write through the alias reached the spread.
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        const reach = reachOf(context, node.right);
        const left = node.left;
        const unwrappedLeft = unwrapExpression(ts, left);
        if (
          (reach.self || reach.holds || reach.unknown) &&
          (ts.isObjectLiteralExpression(unwrappedLeft) || ts.isArrayLiteralExpression(unwrappedLeft))
        ) {
          // `({ props: target } = { props })` is a pattern on the LEFT of `=`:
          // the target receives the member, so a write through it is a write
          // into the spread object.
          bindAssignmentPattern(unwrappedLeft, reach, 0);
        } else if ((reach.self || reach.holds) && ts.isIdentifier(left)) {
          const target = bindingKeyOf(ts, checker, left);
          const source = unwrapExpression(ts, node.right);
          // `alias = holder` binds the same container, exactly like the
          // declaration form.
          if (ts.isIdentifier(source)) {
            const origin = bindingKeyOf(ts, checker, source);
            if (origin !== target && model.sameAs.get(target) !== origin) {
              model.sameAs.set(target, origin);
              changed = true;
            }
          }
          if (record(target, reach)) changed = true;
        } else if (
          (reach.self || reach.holds) &&
          (ts.isPropertyAccessExpression(left) || ts.isElementAccessExpression(left))
        ) {
          // `holder.inner = props`: the container now stores the object under
          // that member, so a later `holder.inner[key] = v` is a write into it.
          // The base is any expression that resolves to a container - a plain
          // `holder` was the only shape followed, and `holder.inner.props = props`
          // (a container two levels down) went unrecorded.
          const name = ts.isPropertyAccessExpression(left)
            ? left.name.text
            : staticElementKey(ts, checker, left.argumentExpression);
          const base = reachOf(context, left.expression);
          if (name !== undefined) {
            // An opaque member set already means "any key may be the object":
            // the write is what the call-site analysis refuses, not this record.
            if (base.holds !== undefined && !base.holds.opaque) {
              const known = base.holds.named.get(name);
              const merged = known === undefined ? reach : unionOf(known, reach);
              if (known === undefined || !sameReach(known, merged)) {
                base.holds.named.set(name, merged);
                changed = true;
              }
            } else if (base.holds === undefined) {
              // A base the model does not know as a container (`holder` before
              // its literal is read) gets a container of its own, keyed by the
              // same binding, so the member is not lost.
              const root = ts.isIdentifier(left.expression) ? bindingKeyOf(ts, checker, left.expression) : undefined;
              if (root !== undefined) {
                model.holds.set(root, holdsOf(new Map<string, Reach>([[name, reach]])));
                changed = true;
              }
            }
          } else if (base.holds !== undefined && !base.holds.opaque) {
            // `holder[slot] = props`: the member's NAME is unknown, so the value
            // is recorded as an unnamed member - a read at any computed key, and
            // a read at the name `slot` finally evaluates to, still finds it.
            if (!base.holds.unnamed.some((known) => sameReach(known, reach))) {
              base.holds.unnamed.push(reach);
              changed = true;
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
    if (!changed) break;
  }
  return model;
};

/**
 * The type NODE that declares an expression's tuple shape: its annotation, or
 * the assertion its initializer carries (`const args = [props, ...rest] as
 * const`). The resolved TYPE cannot say it - every tuple inherits Array's
 * numeric index, so an optional slot and a rest tail look the same there.
 */
const tupleTypeNodeOf = (
  ts: TsApi,
  checker: TypeChecker | undefined,
  expression: import('typescript').Expression,
  depth = 0,
): import('typescript').TypeNode | undefined => {
  if (depth > 4 || !checker) return undefined;
  let node = expression;
  while (ts.isParenthesizedExpression(node)) node = node.expression;
  if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) return node.type;
  if (!ts.isIdentifier(node)) return undefined;
  const symbol = checker.getSymbolAtLocation(node);
  for (const declaration of symbol?.declarations ?? []) {
    if (!ts.isVariableDeclaration(declaration)) continue;
    if (declaration.type) return declaration.type;
    if (declaration.initializer) return tupleTypeNodeOf(ts, checker, declaration.initializer, depth + 1);
  }
  return undefined;
};

/**
 * The array literal an expression evaluates to, through an identifier and an
 * assertion (`const args = [...rest, props] as const`).
 */
const arrayLiteralOf = (
  ts: TsApi,
  checker: TypeChecker | undefined,
  expression: import('typescript').Expression,
  depth = 0,
): import('typescript').ArrayLiteralExpression | undefined => {
  if (depth > 4 || !checker) return undefined;
  const inner = unwrapExpression(ts, expression);
  if (ts.isArrayLiteralExpression(inner)) return inner;
  let asserted: import('typescript').Expression = expression;
  while (ts.isParenthesizedExpression(asserted)) asserted = asserted.expression;
  if (ts.isAsExpression(asserted) || ts.isSatisfiesExpression(asserted)) {
    const value = asserted.expression;
    if (ts.isArrayLiteralExpression(value)) return value;
  }
  if (!ts.isIdentifier(inner)) return undefined;
  const symbol = checker.getSymbolAtLocation(inner);
  for (const declaration of symbol?.declarations ?? []) {
    if (ts.isVariableDeclaration(declaration) && declaration.initializer) {
      return arrayLiteralOf(ts, checker, declaration.initializer, depth + 1);
    }
  }
  return undefined;
};

/**
 * The width a tuple delivers: the slots it REQUIRES and the slots it can have.
 * A `[number?]` allows 0 or 1, and a `[...T[]]` tail allows any number - the
 * type is a bound, never the delivered count. Reading the maximum as fact
 * checked the wrong parameter: `const prefix: [number?] = [];
 * decorate(...prefix, props)` handed `props` to parameter 0 while the verdict
 * was read at parameter 1, and the build shipped a runtime-built attribute.
 */
const tupleWidthOf = (
  ts: TsApi,
  checker: TypeChecker | undefined,
  expression: import('typescript').Expression,
): { min: number; max: number } => {
  const typeNode = tupleTypeNodeOf(ts, checker, expression);
  if (typeNode && ts.isTupleTypeNode(typeNode)) {
    let min = 0;
    let max = 0;
    let rest = false;
    for (const element of typeNode.elements) {
      const optional = ts.isOptionalTypeNode(element) || (ts.isNamedTupleMember(element) && element.questionToken !== undefined);
      const dotted = ts.isRestTypeNode(element) || (ts.isNamedTupleMember(element) && element.dotDotDotToken !== undefined);
      if (dotted) {
        rest = true;
        continue;
      }
      max += 1;
      if (!optional) min += 1;
    }
    return { min, max: rest ? Number.POSITIVE_INFINITY : max };
  }
  // `as const` is a TypeReference named `const`, not a tuple: the literal itself
  // says whether the values can be enumerated (`[...rest, props]` cannot).
  const literal = arrayLiteralOf(ts, checker, expression);
  if (literal) {
    if (literal.elements.some((element) => ts.isSpreadElement(element))) {
      return { min: 0, max: Number.POSITIVE_INFINITY };
    }
    return { min: literal.elements.length, max: literal.elements.length };
  }
  if (!checker) return { min: 0, max: 0 };
  let min = 0;
  let max = 0;
  for (const property of checker.getTypeAtLocation(unwrapExpression(ts, expression)).getProperties()) {
    if (!/^\d+$/.test(property.name)) continue;
    const index = Number(property.name) + 1;
    max = Math.max(max, index);
    if (!(property.flags & ts.SymbolFlags.Optional)) min = Math.max(min, index);
  }
  return { min, max };
};

/** The largest numeric member a container stores, plus one. */
const storedLength = (holds: Holds | undefined): number => {
  if (!holds) return 0;
  let count = 0;
  for (const name of holds.named.keys()) if (/^\d+$/.test(name)) count = Math.max(count, Number(name) + 1);
  return count;
};

/**
 * The elements of a tuple spread argument (`decorate(...args)`), when the
 * argument is an array literal or a `const` bound to one: the positions the call
 * receives are then known, so the callee's summary still applies.
 */
const tupleElementsOf = (
  ts: TsApi,
  checker: TypeChecker | undefined,
  expression: import('typescript').Expression,
  depth = 0,
): readonly import('typescript').Expression[] | undefined => {
  if (depth > 4) return undefined;
  const inner = unwrapExpression(ts, expression);
  if (ts.isArrayLiteralExpression(inner)) return inner.elements;
  if (!ts.isIdentifier(inner) || !checker) return undefined;
  const symbol = checker.getSymbolAtLocation(inner);
  const declaration = symbol?.declarations?.[0] ?? symbol?.valueDeclaration;
  if (!declaration || !ts.isVariableDeclaration(declaration) || !declaration.initializer) return undefined;
  return tupleElementsOf(ts, checker, declaration.initializer, depth + 1);
};

/** A write one summarized function performs into one of its parameters. */
type ParameterWrite = 'raw' | 'unknown';

/**
 * The parameter writes of a function, as call-site argument indexes: `writes`
 * holds the positions written under a key the function spells (or under one it
 * cannot read), and `rest` marks a rest parameter whose writes may hit any
 * argument from `index` on. `unreadable` names positions whose binding this
 * summary cannot follow at all — a destructured parameter writes through its
 * elements without any parameter symbol to map back.
 */
interface ParameterSummary {
  readonly writes: Map<number, ParameterWrite>;
  readonly rest?: { readonly index: number; readonly verdict: ParameterWrite };
  readonly unreadable?: ReadonlySet<number>;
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
  /** Positions bound by a pattern (`{ props }`), whose writes have no symbol to follow. */
  const unreadable = new Set<number>();
  fn.parameters.forEach((parameter, index) => {
    if (!ts.isIdentifier(parameter.name)) {
      unreadable.add(index);
      return;
    }
    const symbol = checker.getSymbolAtLocation(parameter.name);
    if (symbol) parameters.set(symbol, { index, rest: parameter.dotDotDotToken !== undefined });
  });
  /**
   * True when `node` is the `this` of the summarized function itself. An arrow
   * inherits the receiver (so the walk continues past it); any other function or
   * class on the way up has one of its own, and `this` there is not an argument.
   */
  const thisOfCallee = (node: Node): boolean => {
    let current: Node | undefined = node.parent;
    while (current) {
      if (ts.isClassLike(current)) return false;
      if (isFunctionLike(ts, current)) {
        if (current === fn) return true;
        if (!ts.isArrowFunction(current)) return false;
      }
      current = current.parent;
    }
    return false;
  };
  const writes = new Map<number, ParameterWrite>();
  const state: {
    writes: Map<number, ParameterWrite>;
    rest?: { index: number; verdict: ParameterWrite };
    unreadable?: ReadonlySet<number>;
  } = { writes };
  if (unreadable.size) state.unreadable = unreadable;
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
    // `this` is the receiver, which is argument 0 of a method call on the object.
    if (inner.kind === ts.SyntaxKind.ThisKeyword) {
      return thisOfCallee(inner) ? { index: 0, rest: false } : undefined;
    }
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
  /**
   * True when the VALUE of `node` is only inspected: an `if`/loop condition, a
   * conditional's test, `!x`, `typeof x`, or an operand of `&&`/`||`/`??` that
   * is itself inspected. `const target = input || {}` is NOT such a position -
   * the expression evaluates to `input`, and the binding then writes through it.
   */
  const testedUse = (node: Node): boolean => {
    const parent = node.parent;
    if (!parent) return false;
    if (ts.isParenthesizedExpression(parent) || ts.isAsExpression(parent) || ts.isSatisfiesExpression(parent) || ts.isNonNullExpression(parent)) {
      return testedUse(parent);
    }
    if (ts.isIfStatement(parent) || ts.isWhileStatement(parent) || ts.isDoStatement(parent)) {
      return parent.expression === node;
    }
    if (ts.isConditionalExpression(parent)) return parent.condition === node;
    if (ts.isPrefixUnaryExpression(parent) && parent.operator === ts.SyntaxKind.ExclamationToken) return true;
    if (ts.isTypeOfExpression(parent)) return true;
    if (
      ts.isBinaryExpression(parent) &&
      (parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
        parent.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
        parent.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
    ) {
      return testedUse(parent);
    }
    return false;
  };
  const boundedUse = (node: Node): boolean => {
    const parent = node.parent;
    if (!parent) return false;
    if (
      (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) &&
      parent.expression === node
    ) {
      return true;
    }
    // Truthiness tests (`if (obj) …`, `obj ? … : …`, `!obj`, `typeof obj`) read
    // the value and hand it nowhere. A logical expression is only safe when the
    // EXPRESSION ITSELF is tested: `const target = input || {}` stores `input`.
    if (ts.isPrefixUnaryExpression(parent) && parent.operator === ts.SyntaxKind.ExclamationToken) return true;
    if (ts.isTypeOfExpression(parent)) return true;
    // `void obj` evaluates the value and DISCARDS it - `void _unused;` is how a
    // parameter says it is deliberately unused, so it is a read like `typeof`.
    if (ts.isVoidExpression(parent)) return true;
    return testedUse(node) || (ts.isCallExpression(parent) && parent.arguments.some((argument) => argument === node));
  };

  visiting.add(fn);
  const visit = (node: Node): void => {
    if (ts.isIdentifier(node)) {
      const symbol = checker.getSymbolAtLocation(node);
      const slot = symbol ? parameters.get(symbol) : undefined;
      if (slot && !boundedUse(node)) mark(slot, 'unknown');
    }
    // `this` IS the receiver, so handing it on (`return this`, `store(this)`,
    // `{ receiver: this }`) gives the caller's object to code this body does not
    // own. A write through it (`this[key] = v`) is judged below by `slotOf`.
    if (node.kind === ts.SyntaxKind.ThisKeyword && thisOfCallee(node) && !boundedUse(node)) {
      mark({ index: 0, rest: false }, 'unknown');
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
    if (ts.isCallExpression(node)) {
      // An OPTIONAL call is a call: `inner?.(o)` hands the parameter to a body
      // this summary has to read exactly like `inner(o)` when `inner` exists.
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
   * Judge a CALL that receives the spread object — at ANY argument position
   * (`decorate(props, props, attr)`), through a tuple spread (`decorate(...args)`),
   * through a container that holds it (`{ props }`), or as a method receiver
   * (`props.update()`, including a write through `this` in the callee) — as a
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
  const model = referenceModelOf(ts, checker, sourceFile, declaration);
  if (!model.self.size) return undefined;
  const context: ReachContext = { ts, checker, model };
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
  /** The spread object a write target's base denotes, if it is the object itself. */
  const targetIsObject = (target: import('typescript').Expression | undefined): boolean => {
    const reach = reachOf(context, target);
    // `unknown` means the chain continues past the cap: it may be the object,
    // so the write is judged instead of dropped.
    return reach.self === true || reach.unknown === true;
  };
  /**
   * The positions a call receives the object at: the argument index for a plain
   * argument, `'container'` when the callee gets a container that holds it (it
   * can reach the object through the member, so the position is unprovable), and
   * `spread` when a spread argument may carry it at an index this analysis
   * cannot name.
   */
  const receivedPositions = (
    call: import('typescript').CallExpression,
  ): { positions: Map<number, 'self' | 'container'>; spread: boolean } => {
    const positions = new Map<number, 'self' | 'container'>();
    let spread = false;
    /**
     * The position the NEXT argument lands at. Counting the tuple from zero
     * made `decorate(false, ...args)` hand `props` to the callee's SECOND
     * parameter while the verdict was read at the first: the flag was judged,
     * the object was written, and the spread stayed provable.
     */
    let next = 0;
    /** True once an argument consumed positions this analysis cannot name. */
    let open = false;
    const offer = (at: number, reach: Reach): void => {
      // A container that stores nothing the analysis can follow (`{}`, an
      // options object) cannot hand the object on, so it is not a position.
      if (!carriesObject(reach)) return;
      // An argument after an unnameable spread could be at any position: the
      // callee's summary cannot be mapped onto it, so the call proves nothing.
      if (open) {
        spread = true;
        return;
      }
      positions.set(at, reach.self ? 'self' : 'container');
    };
    for (const argument of call.arguments) {
      if (!ts.isSpreadElement(argument)) {
        offer(next, reachOf(context, argument));
        next += 1;
        continue;
      }
      // `decorate(...args)` hands over a tuple: with the elements in hand the
      // positions are still known, and a nested hole in that tuple is not.
      const elements = tupleElementsOf(ts, checker, argument.expression);
      if (!elements) {
        if (carriesObject(reachOf(context, argument.expression))) spread = true;
        open = true;
        continue;
      }
      // The elements are what the CALLEE receives, so their reach is read at
      // the call, not at the literal that first spelled them: `const args =
      // [{}, key]; args[0] = props; decorate(...args)` hands over `props`, and
      // reading the initializer kept the empty object the tuple started as.
      const container = reachOf(context, argument.expression);
      if (container.holds?.opaque) {
        if (carriesObject(container)) spread = true;
        open = true;
        continue;
      }
      // The values the call receives are the ones the ARRAY really holds: what
      // the model stored (the literal plus every write), floored by the type's
      // required slots and bounded by what the type allows. A `[number?]`
      // initialized `[]` delivers NOTHING, so `props` lands on parameter 0 -
      // reading the type's one slot as fact judged the parameter after it.
      const width = tupleWidthOf(ts, checker, argument.expression);
      if (width.max === Number.POSITIVE_INFINITY) {
        // A rest tail makes the width unknowable: no position is nameable.
        if (carriesObject(container)) spread = true;
        open = true;
        continue;
      }
      // The literal's own slots count even when they carry nothing the walk
      // follows: `[42]` is one argument, and `[]` is none.
      const total = Math.min(
        Math.max(elements.length, storedLength(container.holds), width.min),
        Math.max(width.max, width.min),
      );
      let shifted = false;
      for (let at = 0; at < total; at++) {
        const element = elements[at];
        if (element && ts.isSpreadElement(element)) {
          if (carriesObject(reachOf(context, element.expression))) spread = true;
          shifted = true;
        }
        const reach = container.holds
          ? readMember(container.holds, String(at))
          : element && !ts.isSpreadElement(element)
            ? reachOf(context, element)
            : {};
        if (!carriesObject(reach)) continue;
        if (shifted) {
          spread = true;
          continue;
        }
        offer(next + at, reach);
      }
      if (shifted) open = true;
      else if (!open) next += total;
    }
    return { positions, spread };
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
    // An OPTIONAL call (`decorate?.(props, key)`) reaches the same callee, and
    // the analysis cannot prove the callee is undefined: skipping it made every
    // summarised write disappear behind a `?.`.
    if (afterDeclaration && ts.isCallExpression(node)) {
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
        //
        // EVERY position is judged: `decorate(props, props, attr)` writes the
        // second one, and matching only the first argument let that through.
        const { positions, spread } = receivedPositions(node);
        // A method call ON the object (`props.update(…)`) can mutate its own
        // receiver the same way, including through `this` inside the method.
        const receiver = ts.isPropertyAccessExpression(node.expression)
          ? reachOf(context, node.expression.expression)
          : {};
        const summary =
          positions.size || spread || carriesObject(receiver)
            ? parameterWritesOf(ts, checker, node.expression, attribute)
            : undefined;
        const verdictAt = (index: number, how: 'self' | 'container'): ParameterWrite | undefined => {
          // A container is not the object the callee was handed: it can reach it
          // through the member, so the position proves nothing.
          if (how === 'container') return 'unknown';
          if (summary === undefined) return 'unknown';
          if (summary.unreadable?.has(index)) return 'unknown';
          return summary.writes.get(index) ?? summary.rest?.verdict;
        };
        for (const [index, how] of positions) {
          const verdict = verdictAt(index, how);
          if (!verdict) continue;
          found = { kind: verdict === 'raw' ? 'raw' : 'written', node: node.arguments[index] ?? node };
          break;
        }
        if (!found && spread) found = { kind: 'written', node };
        // A receiver that stores nothing (`[1, 2].join(…)`, a fresh `{}`) cannot
        // hand the object on, so its method writes nothing of ours.
        if (!found && carriesObject(receiver)) {
          // Only the OBJECT itself keeps its own summary; a container receiver
          // (`holder.update()`) proves nothing about the member it stores. A
          // reach that is both is the object, and its member map is the object's
          // own: the summary decides.
          const verdict: ParameterWrite | undefined =
            receiver.self !== true
              ? 'unknown'
              : summary === undefined
                ? 'unknown'
                : summary.unreadable?.has(0)
                  ? 'unknown'
                  : summary.writes.get(0) ?? summary.rest?.verdict;
          if (verdict === 'raw') found = { kind: 'raw', node: node.expression };
          else if (verdict === 'unknown') found = { kind: 'written', node: node.expression };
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
   * One JSX spread on a DOM element. In production the stamp is gone, so this
   * spread is the only thing left that could write the attribute - and no
   * artifact scan can see a name built at render time. Only three shapes are
   * PROVEN here: an inline object literal with statically known keys, a local
   * `const` whose every use is a spread, and the verified helper. Everything
   * else is `unproven`, with the two documented migrations in the message. A
   * spread on a component stays ordinary prop forwarding.
   */
  type SpreadVerdict =
    | { readonly kind: 'ok' }
    | { readonly kind: 'raw'; readonly node: Node }
    | { readonly kind: 'computed'; readonly node: Node }
    | { readonly kind: 'helper'; readonly node: Node }
    | { readonly kind: 'optional'; readonly node: Node }
    | { readonly kind: 'unproven'; readonly node: Node; readonly why: 'binding' | 'opaque'; readonly name?: string };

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

  /**
   * Every reference to a symbol except its declaration. The shape of these uses
   * is the whole proof for a `const` spread: a binding says nothing about what
   * happens to the object afterwards, the uses do.
   */
  const usesOf = (symbol: import('typescript').Symbol | undefined, name: string): Node[] => {
    const uses: Node[] = [];
    /**
     * The binding a reference resolves to. In `{ props }` the identifier is the
     * SHORTHAND PROPERTY's symbol, not the variable's - reading it kept every
     * `const holder = { props }` container out of the use list, so a write
     * through the member looked like a clean spread.
     */
    const symbolAt = (node: import('typescript').Identifier): import('typescript').Symbol | undefined => {
      const parent = node.parent;
      if (parent && ts.isShorthandPropertyAssignment(parent) && parent.name === node) {
        return checker?.getShorthandAssignmentValueSymbol(parent) ?? checker?.getSymbolAtLocation(node);
      }
      // `export { props }` names an EXPORT alias; the object it hands on is the
      // local binding behind it.
      if (parent && ts.isExportSpecifier(parent)) return checker?.getExportSpecifierLocalTargetSymbol(parent);
      return checker?.getSymbolAtLocation(node);
    };
    const scan = (node: Node): void => {
      if (!ts.isIdentifier(node) || node.text !== name || isBindingName(ts, node)) {
        ts.forEachChild(node, scan);
        return;
      }
      // With a checker the symbol decides; without one the caller has already
      // proved the name means a single binding, so the text is that binding.
      if (symbol === undefined || symbolAt(node) === symbol) uses.push(node);
      ts.forEachChild(node, scan);
    };
    scan(sourceFile);
    return uses;
  };

  /**
   * A reference read only as a spread: `{...obj}` in JSX or inside a literal,
   * or a read of one of its PRIMITIVE members (`props.title` in the text of the
   * element). A primitive cannot be written back into the object, so the read
   * is data; anything object-valued stays unproven, because that value can be
   * written under a runtime key.
   */
  const spreadRead = (node: Node): boolean => {
    const parent = node.parent;
    if (parent === undefined) return false;
    if (ts.isJsxSpreadAttribute(parent) && parent.expression === node) return true;
    if (ts.isSpreadAssignment(parent) && parent.expression === node) return true;
    if (!ts.isPropertyAccessExpression(parent) && !ts.isElementAccessExpression(parent)) return false;
    if (parent.expression !== node) return false;
    const owner = parent.parent;
    const written =
      owner !== undefined &&
      ((ts.isBinaryExpression(owner) &&
        owner.left === parent &&
        owner.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        owner.operatorToken.kind <= ts.SyntaxKind.LastAssignment) ||
        ts.isDeleteExpression(owner) ||
        // A member that is CALLED hands the object to the callee as its
        // receiver (`props.assign(…)`): the callee can write through `this`,
        // and an index signature makes the read look like a primitive.
        (ts.isCallExpression(owner) && owner.expression === parent));
    if (written || !checker) return false;
    return isPrimitiveValue(ts, checker.getTypeAtLocation(parent));
  };

  /**
   * The one write an unproven object still spells out: `props['data-testid'] = …`
   * (any case spelling) names the attribute statically, so it is `RAW_ATTRIBUTE`
   * and not the generic "cannot prove this object" verdict. A read of the same
   * key is not a write and stays unproven.
   */
  const explicitAttributeWrite = (symbol: import('typescript').Symbol | undefined, name: string): Node | undefined => {
    const policed = attribute.toLowerCase();
    for (const use of usesOf(symbol, name)) {
      const parent = use.parent;
      if (!parent) continue;
      const key =
        ts.isPropertyAccessExpression(parent) && parent.expression === use
          ? parent.name.text
          : ts.isElementAccessExpression(parent) && parent.expression === use
            ? staticElementKey(ts, checker, parent.argumentExpression)
            : undefined;
      if (key === undefined || key.toLowerCase() !== policed) continue;
      const owner = parent.parent;
      const written =
        owner !== undefined &&
        ((ts.isBinaryExpression(owner) &&
          owner.left === parent &&
          owner.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
          owner.operatorToken.kind <= ts.SyntaxKind.LastAssignment) ||
          ts.isDeleteExpression(owner));
      if (written) return ts.isPropertyAccessExpression(parent) ? parent.name : (parent as import('typescript').ElementAccessExpression).argumentExpression;
    }
    return undefined;
  };

  /**
   * The object literal a spread is PROVEN to render: an inline literal, or a
   * local `const` initialized with one whose every OTHER use is a spread read.
   * `const props = {…}` is not a proof of immutability - passing it to a call,
   * assigning it to an alias, writing through a member or exporting it all keep
   * the attribute reachable at runtime, and none of those leave a trace the
   * artifact scan could see.
   */
  const provenLiteral = (
    expression: import('typescript').Expression,
    depth: number,
  ): import('typescript').ObjectLiteralExpression | undefined => {
    if (depth > 4) return undefined;
    const node = unwrapExpression(ts, expression);
    if (ts.isObjectLiteralExpression(node)) return node;
    if (!ts.isIdentifier(node)) return undefined;
    let declaration: import('typescript').VariableDeclaration | undefined;
    let uses: Node[];
    if (checker) {
      const symbol = checker.getSymbolAtLocation(node);
      const owner = symbol?.valueDeclaration;
      if (!symbol || !owner || !ts.isVariableDeclaration(owner)) return undefined;
      declaration = owner;
      uses = usesOf(symbol, node.text);
    } else {
      // A module outside every tsconfig has no symbol to resolve: the name must
      // then mean ONE thing in the file, or the spread stays opaque.
      const declarations = declarationsNamedIn(ts, sourceFile, node.text);
      if (declarations.length !== 1) return undefined;
      const only = declarations[0];
      if (!ts.isVariableDeclaration(only)) return undefined;
      declaration = only;
      uses = usesOf(undefined, node.text);
    }
    if (!declaration.initializer) return undefined;
    if (!ts.isVariableDeclarationList(declaration.parent) || (declaration.parent.flags & ts.NodeFlags.Const) === 0) {
      return undefined;
    }
    if (!uses.every(spreadRead)) return undefined;
    return provenLiteral(declaration.initializer, depth + 1);
  };

  const classifySpread = (
    expression: import('typescript').Expression,
    dom: boolean,
    depth = 0,
  ): SpreadVerdict => {
    if (depth > 4) return dom ? { kind: 'unproven', node: expression, why: 'opaque' } : { kind: 'ok' };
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
    const literal = provenLiteral(node, depth);
    if (literal) return classifyLiteral(literal, dom, depth);
    // A component keeps ordinary prop forwarding: what it renders is judged on
    // its own JSX. A DOM element is where the attribute lands, so an unproven
    // object there is refused with both migrations.
    if (!dom) return { kind: 'ok' };
    if (ts.isIdentifier(node)) {
      const symbol = checker?.getSymbolAtLocation(node);
      const spelled = explicitAttributeWrite(symbol, node.text);
      if (spelled) return { kind: 'raw', node: spelled };
      return { kind: 'unproven', node, why: 'binding', name: node.text };
    }
    return { kind: 'unproven', node, why: 'opaque' };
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
    if (verdict.kind === 'unproven') {
      const what =
        verdict.why === 'binding' && verdict.name !== undefined
          ? checker || declarationsNamedIn(ts, sourceFile, verdict.name).length === 1
            ? `${JSON.stringify(verdict.name)} is not proven here: a local const only counts when its initializer is an object literal with statically known keys AND every other use of it is a spread. Passing it to a call, assigning it to an alias, writing through a member or exporting it keeps ${JSON.stringify(attribute)} reachable at render time, and a name built at render time is invisible to the artifact scan`
            : `a spread of the name ${JSON.stringify(verdict.name)} is not proven here: this module is outside every tsconfig the build analyzed, so its symbol cannot be resolved and the object's keys cannot be read`
          : `${JSON.stringify(verdict.node.getText(sourceFile))} is not an inline object literal, so macro mode cannot read its keys`;
      error(
        'UNSAFE_SPREAD',
        verdict.node,
        `${what}. Enumerate the props the element needs ({...{ id: props.id }}), or strip the reserved key with the verified helper ({...omitTestIdAttribute(props)} from @playwright-elements/testids/strippable - the adapter forces the removal in production and keeps the stamp in E2E)`,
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
