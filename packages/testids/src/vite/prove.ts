/**
 * The narrow deletability prover for the strict Vite adapter (node-only).
 *
 * A strict build deletes a stamp together with its argument, so the argument
 * must be provably free of observable effects - otherwise the E2E lane (where
 * the stamp stays) and the production lane would run different code. This
 * module is deliberately small: it recognizes the shapes the contract allows
 * and refuses everything else with `SIDE_EFFECT` and coordinates. It does NOT
 * model JavaScript semantics (no mutation tracking, no Proxy/setter/constructor
 * analysis, no rest-argument mapping): a shape it cannot prove is refused, and
 * the advice is always the same - compute the value into a `const` before the
 * element, so the computation survives in both modes and only the stamp is
 * removed.
 *
 * Contract for a stamp argument (`testIdProps(id)` / `testIdValue(id)`):
 * - a primitive literal (a static ID string, or a key literal);
 * - an identifier bound to a `defineTestId`/`defineTestIdScope` declaration, or
 *   to a `const` chain that resolves to one or to a registry leaf;
 * - a member chain rooted in the generated registry (recognized by symbol) or
 *   in a hand-written registry proven to be a plain object of builder leaves;
 * - a factory call whose callee is one of the above and whose arguments are
 *   keys (see below).
 *
 * Contract for a key inside a factory call (`ids.app.retry(key)`):
 * - a primitive literal;
 * - an identifier bound to an initialized local variable or a parameter whose
 *   type is a supported primitive (`string | number | boolean` or a literal
 *   union). The validity of the VALUE for a specific factory (non-empty,
 *   codec limits) is the application's responsibility: the factory still
 *   validates at runtime in the E2E lane, so validate explicitly in app code
 *   before the stamp when validity is not statically proven.
 *
 * Everything else - property reads, calls, templates, conditionals, operators,
 * writes, `new`, `await` - is refused: reading a getter, calling code or
 * throwing inside the stamp would run in the E2E lane only.
 */

import type { Ts } from '../cli/tsload';

type Node = import('typescript').Node;
type Expression = import('typescript').Expression;
type Symbol = import('typescript').Symbol;
type Checker = import('typescript').TypeChecker;
type Type = import('typescript').Type;

export type ProveVerdict = { ok: true } | { ok: false; node: Node; reason: string };

export interface ProveContext {
  ts: Ts;
  checker: Checker;
  /** The generator ownership header that marks a generated registry module. */
  generatorHeader: string;
  /** Strips `as`/`satisfies`/parens/non-null - TS wrappers with no runtime effect. */
  unwrapped: (expression: Expression) => Expression;
  /** Expression -> exported package helper name (`testIdProps`, `sid`, ...), by symbol; a shadowed local resolves to nothing. */
  resolveHelper: (expression: Expression) => string | undefined;
  /** Follows import/re-export alias chains to the declaring symbol. */
  canonical: (symbol: Symbol | undefined) => Symbol | undefined;
  /** Expression whose root identifier resolves into a generated registry module. */
  isGeneratedRegistryRoot: (expression: Expression) => boolean;
  /** Member chain rooted at a hand-written registry proven to be plain builder data. */
  chainRootsAtHandwrittenRegistry: (expression: Expression) => boolean;
}

/** Package builders whose calls produce test IDs / registries and are pure. */
export const BUILDER_HELPERS: ReadonlySet<string> = new Set([
  'sid',
  'factory',
  'bareFactory',
  'unsafeId',
  'ns',
  'defineTestId',
  'defineTestIdScope',
]);

const MAX_DEPTH = 8;
const MAX_TEXT = 60;

const textOf = (node: Node): string => {
  const text = node.getText();
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}...` : text;
};

const refuse = (node: Node, reason: string): ProveVerdict => ({ ok: false, node, reason });

/** A literal that evaluates to a primitive without running code. */
const isLiteral = (ts: Ts, node: Node): boolean =>
  ts.isStringLiteralLike(node) ||
  ts.isNumericLiteral(node) ||
  node.kind === ts.SyntaxKind.TrueKeyword ||
  node.kind === ts.SyntaxKind.FalseKeyword ||
  node.kind === ts.SyntaxKind.NullKeyword ||
  node.kind === ts.SyntaxKind.UndefinedKeyword;

/** True when the type is `string | number | boolean` or a literal union of those. */
export const isPrimitiveKeyType = (ts: Ts, type: Type): boolean => {
  const flags =
    ts.TypeFlags.String |
    ts.TypeFlags.Number |
    ts.TypeFlags.Boolean |
    ts.TypeFlags.StringLiteral |
    ts.TypeFlags.NumberLiteral |
    ts.TypeFlags.BooleanLiteral;
  if (type.flags & flags) return true;
  if (type.isUnion()) return type.types.every((part) => isPrimitiveKeyType(ts, part));
  return false;
};

/** True when an identifier's declaration is an initialized local binding or a parameter. */
const localBindingOf = (
  ctx: ProveContext,
  node: import('typescript').Identifier,
): import('typescript').VariableDeclaration | import('typescript').ParameterDeclaration | undefined => {
  const symbol = ctx.checker.getSymbolAtLocation(node);
  if (!symbol) return undefined;
  for (const decl of symbol.declarations ?? []) {
    if (ctx.ts.isVariableDeclaration(decl) || ctx.ts.isParameter(decl) || ctx.ts.isBindingElement(decl)) return decl as never;
  }
  return undefined;
};

/** The leftmost identifier of a member chain (`ids.app.retry` -> `ids`). */
const rootIdentifierOf = (ts: Ts, node: Expression): import('typescript').Identifier | undefined => {
  let current = node;
  while (
    ts.isPropertyAccessExpression(current) ||
    ts.isElementAccessExpression(current) ||
    ts.isCallExpression(current)
  ) {
    if (current.questionDotToken) return undefined;
    current = current.expression;
  }
  return ts.isIdentifier(current) ? current : undefined;
};

/** A member chain rooted at an identifier: `ids.app.retry`, `ids.hero['title']`. */
const isMemberChain = (ts: Ts, node: Expression): boolean =>
  (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && !node.questionDotToken;

/**
 * The statically known value of a key EXPRESSION (an element-access argument,
 * a mutator's key argument): a literal, or an identifier bound by a `const` to
 * a literal. A bare identifier is a variable reference, not a name - `attrs[key]`
 * reads the VALUE of `key`. A `let` key is computed at runtime and returns
 * undefined.
 */
export const staticKeyExpression = (
  ts: Ts,
  checker: Checker,
  unwrapped: (expression: Expression) => Expression,
  expr: Node | undefined,
): string | undefined => {
  if (!expr) return undefined;
  const node = unwrapped(expr as Expression);
  if (ts.isStringLiteralLike(node) || ts.isNumericLiteral(node)) return node.text;
  if (ts.isIdentifier(node)) {
    const symbol = checker.getSymbolAtLocation(node);
    for (const decl of symbol?.declarations ?? []) {
      if (
        ts.isVariableDeclaration(decl) &&
        decl.initializer &&
        (decl.parent.flags & ts.NodeFlags.Const) !== 0
      ) {
        const init = unwrapped(decl.initializer);
        if (ts.isStringLiteralLike(init) || ts.isNumericLiteral(init)) return init.text;
      }
    }
  }
  return undefined;
};

/**
 * The statically known name of a property key in a literal: an
 * identifier/string/numeric literal name, or a computed key whose expression
 * is statically known (see {@link staticKeyExpression}).
 */
export const staticKeyName = (
  ts: Ts,
  checker: Checker,
  unwrapped: (expression: Expression) => Expression,
  key: Node | undefined,
): string | undefined => {
  if (!key) return undefined;
  if (ts.isIdentifier(key) || ts.isStringLiteralLike(key) || ts.isNumericLiteral(key)) return key.text;
  if (ts.isComputedPropertyName(key)) return staticKeyExpression(ts, checker, unwrapped, key.expression);
  return undefined;
};

/** True when any assignment, `++`/`--` or `delete` appears inside the node. */
export const writesInside = (ts: Ts, node: Node): boolean => {
  if (
    ts.isBinaryExpression(node) &&
    node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
    node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
  ) {
    return true;
  }
  if (ts.isPrefixUnaryExpression(node)) {
    return node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken;
  }
  if (ts.isPostfixUnaryExpression(node) || ts.isDeleteExpression(node)) return true;
  let found = false;
  ts.forEachChild(node, (child) => {
    if (!found && writesInside(ts, child)) found = true;
  });
  return found;
};

/**
 * A plain data value: literals, object/array literals of statically named plain
 * members, and package-builder calls with plain arguments (which carry a
 * `builderLeaf` flag as positive evidence the value is test-ID data). Purely
 * syntactic — no mutation tracking. Used for hand-written registries and for
 * the module-removal whitelist.
 */
export const plainDataValue = (
  ctx: ProveContext,
  expr: Expression,
  depth = 0,
): { plain: boolean; builderLeaf: boolean } => {
  const { ts, checker, unwrapped, resolveHelper, canonical } = ctx;
  if (depth > MAX_DEPTH) return { plain: false, builderLeaf: false };
  const node = unwrapped(expr);
  if (isLiteral(ts, node)) return { plain: true, builderLeaf: false };
  if (ts.isIdentifier(node)) {
    // A read of another binding is not an effect, but the VALUE is unknown;
    // only a const chain to a plain value keeps the object provable.
    const symbol = canonical(checker.getSymbolAtLocation(node));
    for (const decl of symbol?.declarations ?? []) {
      if (ts.isVariableDeclaration(decl) && decl.initializer && (decl.parent.flags & ts.NodeFlags.Const) !== 0) {
        return plainDataValue(ctx, decl.initializer, depth + 1);
      }
    }
    return { plain: false, builderLeaf: false };
  }
  if (ts.isCallExpression(node) && !node.questionDotToken) {
    const helper = resolveHelper(node.expression);
    if (helper && BUILDER_HELPERS.has(helper)) {
      for (const arg of node.arguments) {
        if (ts.isSpreadElement(arg)) return { plain: false, builderLeaf: false };
        if (!plainDataValue(ctx, arg, depth + 1).plain) return { plain: false, builderLeaf: false };
      }
      return { plain: true, builderLeaf: true };
    }
    return { plain: false, builderLeaf: false };
  }
  if (ts.isObjectLiteralExpression(node) || ts.isArrayLiteralExpression(node)) {
    let builderLeaf = false;
    const elements: readonly Node[] = ts.isObjectLiteralExpression(node) ? node.properties : node.elements;
    for (const element of elements) {
      if (ts.isSpreadAssignment(element) || ts.isSpreadElement(element)) {
        const inner = plainDataValue(ctx, element.expression, depth + 1);
        if (!inner.plain) return { plain: false, builderLeaf: false };
        builderLeaf = builderLeaf || inner.builderLeaf;
        continue;
      }
      if (ts.isPropertyAssignment(element)) {
        const name = element.name;
        if (ts.isComputedPropertyName(name) && staticKeyName(ts, checker, unwrapped, name) === undefined) {
          return { plain: false, builderLeaf: false };
        }
        const value = plainDataValue(ctx, element.initializer, depth + 1);
        if (!value.plain) return { plain: false, builderLeaf: false };
        builderLeaf = builderLeaf || value.builderLeaf;
        continue;
      }
      if (ts.isObjectLiteralExpression(node)) return { plain: false, builderLeaf: false };
      const value = plainDataValue(ctx, element as Expression, depth + 1);
      if (!value.plain) return { plain: false, builderLeaf: false };
      builderLeaf = builderLeaf || value.builderLeaf;
    }
    return { plain: true, builderLeaf };
  }
  return { plain: false, builderLeaf: false };
};

/**
 * Recognizes a hand-written registry: a `const` whose initializer is an
 * object/array literal made only of statically named plain data and
 * package-builder calls, with at least one builder leaf as positive evidence
 * (a module-level config object of plain data is application data, not a
 * registry). Accessors, methods, spreads and runtime-computed keys make the
 * object unprovable, so chains through it are refused. Purely syntactic — no
 * mutation tracking.
 */
export const makeHandwrittenRegistryChecker = (ctx: ProveContext) => {
  const { ts, checker, unwrapped, canonical } = ctx;
  const cache = new Map<Symbol, boolean>();

  return (expression: Expression): boolean => {
    const node = unwrapped(expression);
    const root = rootIdentifierOf(ts, node);
    if (!root || !isMemberChain(ts, node)) return false;
    const symbol = canonical(checker.getSymbolAtLocation(root));
    if (!symbol) return false;
    const cached = cache.get(symbol);
    if (cached !== undefined) return cached;
    let result = false;
    for (const decl of symbol.declarations ?? []) {
      if (ts.isVariableDeclaration(decl) && decl.initializer) {
        const value = plainDataValue(ctx, decl.initializer, 0);
        if (value.plain && value.builderLeaf) {
          result = true;
          break;
        }
      }
    }
    cache.set(symbol, result);
    return result;
  };
};

/**
 * Recognizes the generated registry: the root identifier of the expression
 * resolves (through import aliases and `const` chains, depth-capped) to a
 * declaration in a module carrying the generator ownership header. A local
 * binding that merely spells `ids` resolves to its own declaration and is NOT
 * a generated registry.
 */
export const makeGeneratedRegistryRoot = (ctx: ProveContext, generatorHeader: string) => {
  const { ts, checker, unwrapped, canonical } = ctx;

  const declInGenerated = (symbol: Symbol | undefined, depth: number): boolean => {
    if (!symbol || depth > MAX_DEPTH) return false;
    for (const decl of symbol.declarations ?? []) {
      // Only exported bindings count: a parameter or a local inside the
      // generated module is declared in that file too, but it is not a registry
      // member.
      if (ts.isVariableDeclaration(decl) && decl.getSourceFile().text.startsWith(generatorHeader)) return true;
    }
    return false;
  };

  const identifierRoot = (id: import('typescript').Identifier, depth: number): boolean => {
    if (depth > MAX_DEPTH) return false;
    const symbol = canonical(checker.getSymbolAtLocation(id));
    if (!symbol) return false;
    if (declInGenerated(symbol, depth)) return true;
    for (const decl of symbol.declarations ?? []) {
      if (ts.isVariableDeclaration(decl) && decl.initializer) {
        const init = unwrapped(decl.initializer);
        if (ts.isIdentifier(init)) {
          if (identifierRoot(init, depth + 1)) return true;
        } else if (ts.isPropertyAccessExpression(init) || ts.isElementAccessExpression(init)) {
          const root = rootIdentifierOf(ts, init);
          if (root && identifierRoot(root, depth + 1)) return true;
        }
      }
    }
    return false;
  };

  return (expression: Expression): boolean => {
    const node = unwrapped(expression);
    const root = rootIdentifierOf(ts, node);
    if (!root) return false;
    return identifierRoot(root, 0);
  };
};

/**
 * Creates the prover. `proveId` decides a stamp argument (or a stamp-only
 * initializer); `proveKey` decides an argument inside a factory call.
 */
export const makeStampProver = (ctx: ProveContext) => {
  const { ts, checker, unwrapped, resolveHelper, canonical } = ctx;

  /** Plain data / literal configuration: no observable effect when deleted. */
  const provePlain = (expr: Expression, depth: number): ProveVerdict => {
    if (depth > MAX_DEPTH) return refuse(expr, 'the expression is nested too deeply to prove');
    const node = unwrapped(expr);
    if (isLiteral(ts, node)) return { ok: true };
    if (ts.isIdentifier(node)) {
      // A read of a binding has no effect; follow const chains so a plain
      // const-bound value stays provable, but refuse reassignable bindings.
      const symbol = canonical(checker.getSymbolAtLocation(node));
      for (const decl of symbol?.declarations ?? []) {
        if (ts.isVariableDeclaration(decl) && decl.initializer) {
          if ((decl.parent.flags & ts.NodeFlags.Const) === 0) {
            return refuse(node, `"${textOf(node)}" can be reassigned, so its current value is not provable`);
          }
          return provePlain(decl.initializer, depth + 1);
        }
      }
      return { ok: true }; // a parameter or an import: reading it is not an effect
    }
    if (ts.isObjectLiteralExpression(node) || ts.isArrayLiteralExpression(node)) {
      const properties =
        ts.isObjectLiteralExpression(node) ? node.properties : node.elements;
      for (const element of properties) {
        if (ts.isSpreadAssignment(element) || ts.isSpreadElement(element)) {
          const verdict = provePlain(element.expression, depth + 1);
          if (!verdict.ok) return verdict;
          continue;
        }
        if (ts.isPropertyAssignment(element)) {
          if (ts.isComputedPropertyName(element.name) && staticKeyName(ts, checker, unwrapped, element.name) === undefined) {
            return refuse(element.name, 'computes a key at runtime');
          }
          const verdict = provePlain(element.initializer, depth + 1);
          if (!verdict.ok) return verdict;
          continue;
        }
        if (ts.isShorthandPropertyAssignment(element) || ts.isMethodDeclaration(element) || ts.isGetAccessorDeclaration(element)) {
          return refuse(element, `"${textOf(element)}" is not plain data`);
        }
        const verdict = provePlain(element as Expression, depth + 1);
        if (!verdict.ok) return verdict;
      }
      return { ok: true };
    }
    return refuse(node, `"${textOf(node)}" cannot be proven to be plain data`);
  };

  /** A key inside a factory call: a literal, or a primitive-typed local binding/parameter. */
  const proveKey = (expr: Expression, depth: number): ProveVerdict => {
    if (depth > MAX_DEPTH) return refuse(expr, 'the expression is nested too deeply to prove');
    const node = unwrapped(expr);
    if (isLiteral(ts, node)) return { ok: true };
    if (ts.isIdentifier(node)) {
      const binding = localBindingOf(ctx, node);
      if (!binding) {
        return refuse(node, `"${textOf(node)}" does not resolve to a local binding or parameter; pass a literal or a local value`);
      }
      const type = checker.getTypeAtLocation(node);
      if (isPrimitiveKeyType(ts, type)) return { ok: true };
      return refuse(
        node,
        `"${textOf(node)}" has type "${checker.typeToString(type)}", which is not a supported primitive key type (string | number | boolean); validate the key explicitly before the stamp`,
      );
    }
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      return refuse(
        node,
        `"${textOf(node)}" reads a property that may run a getter; compute the key into a const before the element (const key = row.id) so it runs in both modes`,
      );
    }
    if (ts.isCallExpression(node)) {
      return refuse(node, `"${textOf(node)}" calls code that may have side effects; compute it into a const before the element`);
    }
    if (ts.isTemplateExpression(node) || ts.isTaggedTemplateExpression(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      return refuse(node, `"${textOf(node)}" may run toString() on its parts; compute the key into a const before the element`);
    }
    if (ts.isConditionalExpression(node)) {
      return refuse(node, `"${textOf(node)}" is conditional; compute the key into a const before the element`);
    }
    if (ts.isBinaryExpression(node) || ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node) || ts.isDeleteExpression(node)) {
      return refuse(node, `"${textOf(node)}" converts or changes state inside the stamp; move it before the element`);
    }
    return refuse(node, `"${textOf(node)}" cannot be proven free of side effects; compute it into a const before the element`);
  };

  const proveKeyArgs = (args: readonly Node[], depth: number): ProveVerdict => {
    for (const arg of args) {
      if (ts.isSpreadElement(arg)) return refuse(arg, 'a spread argument cannot be proven; pass the key parts explicitly');
      const verdict = proveKey(arg as Expression, depth + 1);
      if (!verdict.ok) return verdict;
    }
    return { ok: true };
  };

  /** A factory call: the callee is a proven factory, every argument is a key. */
  const proveFactoryCall = (call: import('typescript').CallExpression, depth: number): ProveVerdict => {
    const callee = unwrapped(call.expression);
    // Chain: factory('p')(k), defineTestId('a.b', {…})(k), ns('a')('b')(c)
    if (ts.isCallExpression(callee) && !callee.questionDotToken) {
      const inner = resolveHelper(callee.expression);
      if (inner && BUILDER_HELPERS.has(inner)) {
        for (const arg of callee.arguments) {
          if (ts.isSpreadElement(arg)) return refuse(arg, 'a spread argument cannot be proven');
          const verdict = provePlain(arg, depth + 1);
          if (!verdict.ok) return verdict;
        }
        return proveKeyArgs(call.arguments, depth);
      }
      return refuse(call, `"${textOf(call)}" calls code that cannot be proven free of side effects; compute it into a const before the element`);
    }
    // A declared factory: const retryId = defineTestId(…) — resolved by symbol,
    // through named/aliased imports and re-export chains.
    if (ts.isIdentifier(callee)) {
      // A package builder called directly: sid('a-b'), unsafeId('x') — the
      // arguments are plain parts, not keys.
      const direct = resolveHelper(callee);
      if (direct && BUILDER_HELPERS.has(direct) && direct !== 'defineTestId' && direct !== 'defineTestIdScope') {
        for (const arg of call.arguments) {
          if (ts.isSpreadElement(arg)) return refuse(arg, 'a spread argument cannot be proven');
          const verdict = provePlain(arg, depth + 1);
          if (!verdict.ok) return verdict;
        }
        return { ok: true };
      }
      const symbol = canonical(checker.getSymbolAtLocation(callee));
      for (const decl of symbol?.declarations ?? []) {
        if (ts.isVariableDeclaration(decl) && decl.initializer) {
          const init = unwrapped(decl.initializer);
          if (ts.isCallExpression(init) && resolveHelper(init.expression) === 'defineTestId') {
            return proveKeyArgs(call.arguments, depth);
          }
        }
      }
      return refuse(
        call,
        `"${textOf(callee)}" is not a factory declared with defineTestId or exported by the generated registry; a local same-name helper proves nothing`,
      );
    }
    // A registry member: ids.app.retry(key), keys.items.row('BTC', 42)
    if (isMemberChain(ts, callee)) {
      if (ctx.isGeneratedRegistryRoot(callee) || ctx.chainRootsAtHandwrittenRegistry(callee)) {
        return proveKeyArgs(call.arguments, depth);
      }
      return refuse(
        call,
        `"${textOf(callee)}" is not rooted in the generated registry or a proven registry object; a shadowed local "ids" proves nothing`,
      );
    }
    return refuse(call, `"${textOf(call)}" calls code that cannot be proven free of side effects; compute it into a const before the element`);
  };

  /** A stamp argument (testIdProps/testIdValue) or a stamp-only initializer. */
  const proveId = (expr: Expression, depth = 0): ProveVerdict => {
    if (depth > MAX_DEPTH) return refuse(expr, 'the expression is nested too deeply to prove');
    const node = unwrapped(expr);
    if (isLiteral(ts, node)) return { ok: true };
    if (ts.isIdentifier(node)) {
      const direct = checker.getSymbolAtLocation(node);
      // A local binding or parameter: reading it is not an effect, so the stamp
      // may read it. Whether the binding itself can leave with the stamps is
      // decided separately (stamp-only const pass) - kept when its computation
      // must run in both modes, removed when it provably only fed stamps.
      for (const decl of direct?.declarations ?? []) {
        if (ts.isVariableDeclaration(decl) || ts.isParameter(decl) || ts.isBindingElement(decl)) return { ok: true };
      }
      const symbol = canonical(direct);
      for (const decl of symbol?.declarations ?? []) {
        if (ts.isVariableDeclaration(decl) && decl.initializer) {
          const init = unwrapped(decl.initializer);
          if (ts.isCallExpression(init) && (resolveHelper(init.expression) === 'defineTestId' || resolveHelper(init.expression) === 'defineTestIdScope')) {
            return { ok: true };
          }
          if (decl.getSourceFile().text.startsWith(ctx.generatorHeader)) return { ok: true };
          if ((decl.parent.flags & ts.NodeFlags.Const) === 0) {
            return refuse(node, `"${textOf(node)}" can be reassigned, so the stamp cannot read a provable value from it`);
          }
          return proveId(init, depth + 1);
        }
        if (decl.getSourceFile().text.startsWith(ctx.generatorHeader)) return { ok: true };
      }
      return refuse(node, `"${textOf(node)}" is not a proven test ID (a defineTestId declaration, a registry leaf or a factory call)`);
    }
    if (isMemberChain(ts, node)) {
      if (ctx.isGeneratedRegistryRoot(node) || ctx.chainRootsAtHandwrittenRegistry(node)) return { ok: true };
      return refuse(
        node,
        `"${textOf(node)}" reads a property that may run a getter; a strict build removes the stamp and the read with it - read the value into a const that survives, or pass a declared ID`,
      );
    }
    if (ts.isCallExpression(node) && !node.questionDotToken) return proveFactoryCall(node, depth);
    return refuse(node, `"${textOf(node)}" cannot be proven to be a test ID or a side-effect-free value; compute it into a const before the element`);
  };

  return { proveId, proveKey, provePlain };
};

/**
 * True when an expression's VALUE is a test ID: a package-builder call, a
 * factory call whose callee is a registry member or a `defineTestId`-declared
 * factory, a member read rooted in the generated or a proven hand-written
 * registry, or a binding declared in the generated registry. Used to decide
 * whether an un-deletable stamp-only binding must be refused (SIDE_EFFECT)
 * instead of silently kept.
 */
export const makeCarriesTestId = (ctx: ProveContext) => {
  const { ts, checker, unwrapped, resolveHelper, canonical, generatorHeader } = ctx;
  const declaredFactory = (id: import('typescript').Identifier): boolean => {
    const symbol = canonical(checker.getSymbolAtLocation(id));
    for (const decl of symbol?.declarations ?? []) {
      if (ts.isVariableDeclaration(decl) && decl.initializer) {
        const init = unwrapped(decl.initializer);
        if (ts.isCallExpression(init) && resolveHelper(init.expression) === 'defineTestId') return true;
      }
    }
    return false;
  };
  return (expr: Expression): boolean => {
    const node = unwrapped(expr);
    if (ts.isCallExpression(node) && !node.questionDotToken) {
      const callee = unwrapped(node.expression);
      const helper = resolveHelper(callee);
      if (helper !== undefined && BUILDER_HELPERS.has(helper)) return true;
      if (isMemberChain(ts, callee)) {
        return ctx.isGeneratedRegistryRoot(callee) || ctx.chainRootsAtHandwrittenRegistry(callee);
      }
      if (ts.isIdentifier(callee)) return declaredFactory(callee);
      return false;
    }
    if (isMemberChain(ts, node)) {
      return ctx.isGeneratedRegistryRoot(node) || ctx.chainRootsAtHandwrittenRegistry(node);
    }
    if (ts.isIdentifier(node)) {
      const symbol = canonical(checker.getSymbolAtLocation(node));
      for (const decl of symbol?.declarations ?? []) {
        if (decl.getSourceFile().text.startsWith(generatorHeader)) return true;
        if (ts.isVariableDeclaration(decl) && decl.initializer) {
          const init = unwrapped(decl.initializer);
          if (ts.isCallExpression(init) && resolveHelper(init.expression) === 'defineTestId') return true;
        }
      }
    }
    return false;
  };
};

export type StampProver = ReturnType<typeof makeStampProver>;
