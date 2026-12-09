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
  /** When the root resolves into a generated registry, the exported name there (`ids`, `keys`, ...), by symbol - not the local alias spelling. */
  generatedRootExportName?: (expression: Expression) => string | undefined;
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

/**
 * The canonical symbols a key guard may test for: the key's own symbol plus the
 * symbols of simple const-alias initializers (`const key = raw`). Guards match
 * by SYMBOL, not by name, so a shadowed binding (`{ const key = 'safe'; if
 * (!key.trim()) throw … }`) or a different binding (`let raw = 'valid'; …;
 * const key = raw`) never counts for the stamp's key.
 */
const keySymbolsOf = (ctx: ProveContext, id: import('typescript').Identifier, _depth: number): Set<Symbol> => {
  const { ts, checker, canonical, unwrapped } = ctx;
  const symbols = new Set<Symbol>();
  const add = (node: import('typescript').Identifier, d: number): void => {
    if (d > MAX_DEPTH) return;
    const symbol = canonical(checker.getSymbolAtLocation(node));
    if (!symbol || symbols.has(symbol)) return;
    symbols.add(symbol);
    for (const decl of symbol.declarations ?? []) {
      if (ts.isVariableDeclaration(decl) && decl.initializer && (decl.parent.flags & ts.NodeFlags.Const) !== 0) {
        const init = unwrapped(decl.initializer);
        // Only follow const -> const chains: a `let` alias can be reassigned
        // between its own guard and the stamp, so its guard proves a
        // different value than the const captured.
        if (ts.isIdentifier(init)) {
          const initSymbol = canonical(checker.getSymbolAtLocation(init));
          const initConst = (initSymbol?.declarations ?? []).some(
            (dd) => ts.isVariableDeclaration(dd) && (dd.parent.flags & ts.NodeFlags.Const) !== 0,
          );
          if (initConst) add(init, d + 1);
        }
      }
    }
  };
  add(id, 0);
  return symbols;
};

/** True when the expression references an identifier resolving to one of the symbols. */
const referencesSymbol = (ctx: ProveContext, node: Node, symbols: ReadonlySet<Symbol>): boolean => {
  const { ts, checker, canonical } = ctx;
  let found = false;
  const visit = (n: Node): void => {
    if (found) return;
    if (ts.isIdentifier(n)) {
      const s = canonical(checker.getSymbolAtLocation(n));
      if (s && symbols.has(s)) found = true;
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return found;
};

/**
 * True when the identifier resolves to the GLOBAL binding `name`. A guard is
 * only a guard when the function it calls is the one it names: a local
 * `const Number = { isFinite: () => true }` shadows the constructor, and the
 * test then proves nothing about the key - it is app data shaped like a guard.
 * The global is declared by a `.d.ts`; a declaration in a project source file
 * is a shadow, and a name the program cannot resolve at all (a lib-less probe)
 * is not bound locally either.
 */
const isGlobalBinding = (ctx: ProveContext, node: import('typescript').Identifier, name: string): boolean => {
  const { checker, canonical } = ctx;
  const symbol = canonical(checker.getSymbolAtLocation(node));
  if (!symbol) return true;
  if (symbol.getName() !== name) return false;
  return (symbol.declarations ?? []).every((declaration) => declaration.getSourceFile().isDeclarationFile);
};

/**
 * True when the symbol is never written after its declaration: a `const`
 * binding (incl. const destructuring), or a parameter that no assignment,
 * `++`/`--` or `delete` in its function writes. A reassigned parameter or a
 * `let` is mutable, so a guard cannot prove the value that reaches the stamp.
 */
const isImmutableSymbol = (ctx: ProveContext, symbol: Symbol): boolean => {
  const { ts, checker, canonical } = ctx;
  for (const decl of symbol.declarations ?? []) {
    if (ts.isVariableDeclaration(decl)) {
      if ((decl.parent.flags & ts.NodeFlags.Const) === 0) return false;
    } else if (ts.isBindingElement(decl)) {
      const vd = decl.parent.parent;
      if (ts.isVariableDeclaration(vd)) {
        if ((vd.parent.flags & ts.NodeFlags.Const) === 0) return false;
      } else if (!ts.isParameter(vd)) {
        return false;
      }
      // parameter destructuring: fall through to the write scan below
    } else if (ts.isParameter(decl)) {
      // fall through to the write scan below
    } else {
      return false;
    }
  }
  const firstDecl = symbol.declarations?.[0];
  if (!firstDecl) return false;
  const scope = enclosingFunction(ts, firstDecl);
  let free = true;
  /**
   * True when the assignment TARGET writes the symbol. A target is not always
   * an identifier: `[key] = [value]` and `({ key } = source)` assign through a
   * destructuring pattern, where the written names sit inside an array or
   * object literal. A property NAME in a pattern (`({ key: other } = source)`)
   * is a read, and a computed key (`{ [key]: other }`) is one too, so only
   * shorthands, initializers and rest elements are targets.
   */
  const writesTarget = (target: Node): boolean => {
    let found = false;
    const look = (n: Node): void => {
      if (found) return;
      if (ts.isIdentifier(n)) {
        if (canonical(checker.getSymbolAtLocation(n)) === symbol) found = true;
        return;
      }
      if (ts.isParenthesizedExpression(n)) {
        look(n.expression);
        return;
      }
      if (ts.isObjectLiteralExpression(n)) {
        for (const property of n.properties) {
          if (ts.isPropertyAssignment(property)) look(property.initializer);
          else if (ts.isShorthandPropertyAssignment(property)) {
            // `{ key }` names the shorthand's PROPERTY symbol, not the variable:
            // the value symbol is what the destructuring writes.
            const value =
              canonical(checker.getShorthandAssignmentValueSymbol(property)) ??
              canonical(checker.getSymbolAtLocation(property.name));
            if (value && value === symbol) found = true;
          } else if (ts.isSpreadAssignment(property)) look(property.expression);
        }
        return;
      }
      if (ts.isArrayLiteralExpression(n)) {
        for (const element of n.elements) look(element);
        return;
      }
      if (ts.isSpreadElement(n)) look(n.expression);
    };
    look(target);
    return found;
  };
  const visit = (n: Node): void => {
    if (!free) return;
    if (
      ts.isBinaryExpression(n) &&
      n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      n.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
      writesTarget(n.left)
    ) {
      free = false;
      return;
    }
    if (
      (ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) &&
      (n.operator === ts.SyntaxKind.PlusPlusToken || n.operator === ts.SyntaxKind.MinusMinusToken) &&
      ts.isIdentifier(n.operand) &&
      canonical(checker.getSymbolAtLocation(n.operand)) === symbol
    ) {
      free = false;
      return;
    }
    if (ts.isDeleteExpression(n) && ts.isIdentifier(n.expression) && canonical(checker.getSymbolAtLocation(n.expression)) === symbol) {
      free = false;
      return;
    }
    // `for (key of …)` / `for (const … in key)` write the target on every
    // iteration without an assignment operator, and a loop that runs once is
    // enough to ship a value no guard has seen.
    if ((ts.isForOfStatement(n) || ts.isForInStatement(n)) && writesTarget(n.initializer)) {
      free = false;
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(scope);
  return free;
};

/** The literal a const identifier is bound to (through simple const chains), or undefined. */
const constLiteralOf = (ctx: ProveContext, id: import('typescript').Identifier, depth: number): string | number | undefined => {
  if (depth > MAX_DEPTH) return undefined;
  const { ts, checker, canonical, unwrapped } = ctx;
  const symbol = canonical(checker.getSymbolAtLocation(id));
  for (const decl of symbol?.declarations ?? []) {
    if (ts.isVariableDeclaration(decl) && decl.initializer && (decl.parent.flags & ts.NodeFlags.Const) !== 0) {
      const init = unwrapped(decl.initializer);
      if (ts.isStringLiteralLike(init)) return init.text;
      if (ts.isNumericLiteral(init)) return Number(init.text);
      if (ts.isIdentifier(init)) return constLiteralOf(ctx, init, depth + 1);
    }
  }
  return undefined;
};

/** The leftmost identifier of a member chain (`ids.app.retry` -> `ids`). */
export const rootIdentifierOf = (ts: Ts, node: Expression): import('typescript').Identifier | undefined => {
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
 * The full static path of a registry access (`ids.app['root']` -> `['ids','app','root']`).
 * With `allowCalls` (default) call expressions are walked through, so a builder
 * chain (`factory('p')(k)` -> the callee's path) still resolves. With
 * `allowCalls: false` any call INSIDE the chain refuses the path: `ids.app.retry(key())[0]`
 * hides an effectful call in the path, and a registry read must be a pure
 * chain of statically named segments down to a known leaf.
 * Returns undefined when any segment is computed at runtime (`ids.app[pick()]`,
 * `ids[key]`).
 */
export const staticChainPath = (ts: Ts, node: Expression, allowCalls = true): string[] | undefined => {
  const segments: string[] = [];
  let current: Node = node;
  while (true) {
    if (ts.isCallExpression(current)) {
      if (current.questionDotToken || !allowCalls) return undefined;
      current = current.expression;
      continue;
    }
    if (ts.isPropertyAccessExpression(current)) {
      if (current.questionDotToken) return undefined;
      segments.unshift(current.name.text);
      current = current.expression;
      continue;
    }
    if (ts.isElementAccessExpression(current)) {
      if (current.questionDotToken) return undefined;
      const arg = current.argumentExpression;
      if (ts.isStringLiteralLike(arg) || ts.isNumericLiteral(arg)) segments.unshift(arg.text);
      else return undefined;
      current = current.expression;
      continue;
    }
    break;
  }
  if (!ts.isIdentifier(current)) return undefined;
  segments.unshift(current.text);
  return segments;
};

/** The nearest enclosing function-like node (or the source file). */
const enclosingFunction = (ts: Ts, node: Node): Node => {
  let current: Node | undefined = node.parent;
  while (current) {
    if (
      ts.isFunctionDeclaration(current) ||
      ts.isFunctionExpression(current) ||
      ts.isArrowFunction(current) ||
      ts.isMethodDeclaration(current) ||
      ts.isConstructorDeclaration(current) ||
      ts.isGetAccessorDeclaration(current) ||
      ts.isSetAccessorDeclaration(current)
    ) {
      return current;
    }
    if (ts.isSourceFile(current)) return current;
    current = current.parent;
  }
  return node.getSourceFile();
};

/** The callable name of a function-like node, if it has one (declaration or `const f = ...`). */
const functionNameOf = (ts: Ts, fn: Node): string | undefined => {
  if ((ts.isFunctionDeclaration(fn) || ts.isMethodDeclaration(fn)) && fn.name && ts.isIdentifier(fn.name)) return fn.name.text;
  const parent = fn.parent;
  if (parent && ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) return parent.name.text;
  return undefined;
};

/**
 * The object literal an expression denotes, through `const` chains and member
 * reads: `holder`, `holder.outer` and `const alias = holder` all resolve.
 */
const objectLiteralOf = (ctx: ProveContext, expression: Expression, depth = 0): import('typescript').ObjectLiteralExpression | undefined => {
  if (depth > MAX_DEPTH) return undefined;
  const { ts, checker, canonical, unwrapped } = ctx;
  const inner = unwrapped(expression);
  if (ts.isObjectLiteralExpression(inner)) return inner;
  if (ts.isIdentifier(inner)) {
    // In `{ holder }` the name is the SHORTHAND PROPERTY's symbol, not the
    // variable's: the value is what the member holds, so follow that.
    const parent = inner.parent;
    const shorthand =
      parent && ts.isShorthandPropertyAssignment(parent) && parent.name === inner
        ? checker.getShorthandAssignmentValueSymbol(parent)
        : undefined;
    const symbol = shorthand ?? canonical(checker.getSymbolAtLocation(inner));
    for (const declaration of canonical(symbol)?.declarations ?? []) {
      if (ts.isVariableDeclaration(declaration) && declaration.initializer) {
        return objectLiteralOf(ctx, declaration.initializer, depth + 1);
      }
    }
    return undefined;
  }
  if (ts.isPropertyAccessExpression(inner) || ts.isElementAccessExpression(inner)) {
    const name = ts.isPropertyAccessExpression(inner)
      ? inner.name.text
      : ts.isStringLiteralLike(inner.argumentExpression)
        ? inner.argumentExpression.text
        : undefined;
    if (name === undefined) return undefined;
    const literal = objectLiteralOf(ctx, inner.expression, depth + 1);
    for (const property of literal?.properties ?? []) {
      // A SHORTHAND member (`{ holder }`) spells its name on the property too;
      // skipping it here made `state.holder.run()` resolve to nothing.
      const key =
        ts.isPropertyAssignment(property) || ts.isMethodDeclaration(property) || ts.isShorthandPropertyAssignment(property)
          ? property.name
          : undefined;
      const spelled = key === undefined ? undefined : ts.isIdentifier(key) ? key.text : ts.isStringLiteralLike(key) ? key.text : undefined;
      if (spelled !== name) continue;
      if (ts.isPropertyAssignment(property)) return objectLiteralOf(ctx, property.initializer, depth + 1);
      if (ts.isShorthandPropertyAssignment(property)) return objectLiteralOf(ctx, property.name, depth + 1);
    }
  }
  return undefined;
};

/**
 * The function an expression DENOTES - the declaration, not the name it is
 * reached by. `holder.run` where `const holder = { run: render }` is `render`;
 * a method `render() {}` of another object is that method, which is a different
 * function with the same spelling.
 */
const functionOfSymbol = (ctx: ProveContext, symbol: Symbol | undefined, depth: number): Node | undefined => {
  if (depth > MAX_DEPTH) return undefined;
  const { ts, canonical } = ctx;
  const resolved = canonical(symbol);
  for (const declaration of resolved?.declarations ?? []) {
    if (ts.isFunctionDeclaration(declaration) || ts.isMethodDeclaration(declaration)) return declaration;
    if (ts.isVariableDeclaration(declaration) && declaration.initializer) {
      return functionOf(ctx, declaration.initializer, depth + 1);
    }
    if (ts.isPropertyAssignment(declaration)) return functionOf(ctx, declaration.initializer, depth + 1);
    if (ts.isShorthandPropertyAssignment(declaration)) return functionOf(ctx, declaration.name, depth + 1);
  }
  return undefined;
};

/**
 * The function an expression DENOTES - the declaration, not the name it is
 * reached by. A member is the value its literal spells; a value the literal no
 * longer holds (an assignment after it) is NOT resolved here, because reading
 * one write cannot prove what the member holds at the call.
 */
const functionOf = (ctx: ProveContext, expression: Expression, depth = 0): Node | undefined => {
  if (depth > MAX_DEPTH) return undefined;
  const { ts, checker, unwrapped } = ctx;
  const inner = unwrapped(expression);
  if (ts.isArrowFunction(inner) || ts.isFunctionExpression(inner) || ts.isFunctionDeclaration(inner) || ts.isMethodDeclaration(inner)) {
    return inner;
  }
  // `holder.run.bind(holder)` denotes the function it binds.
  if (ts.isCallExpression(inner) && ts.isPropertyAccessExpression(inner.expression)) {
    const method = inner.expression.name.text;
    if (method === 'bind' || method === 'call' || method === 'apply') {
      return functionOf(ctx, inner.expression.expression, depth + 1);
    }
    return undefined;
  }
  if (ts.isIdentifier(inner)) {
    // In `{ render }` the identifier is the SHORTHAND PROPERTY's symbol, not
    // the variable's: the value is what the member holds, so that is what the
    // resolution follows.
    const parent = inner.parent;
    const shorthand =
      parent && ts.isShorthandPropertyAssignment(parent) && parent.name === inner
        ? checker.getShorthandAssignmentValueSymbol(parent)
        : undefined;
    return functionOfSymbol(ctx, shorthand ?? checker.getSymbolAtLocation(inner), depth + 1);
  }
  if (ts.isPropertyAccessExpression(inner) || ts.isElementAccessExpression(inner)) {
    const name = ts.isPropertyAccessExpression(inner)
      ? inner.name.text
      : ts.isStringLiteralLike(inner.argumentExpression)
        ? inner.argumentExpression.text
        : undefined;
    if (name === undefined) return undefined;
    // Only the literal: a member some assignment overwrites has no provable
    // value, and `memberWritten` below is what refuses those calls.
    const literal = objectLiteralOf(ctx, inner.expression, depth + 1);
    for (const property of literal?.properties ?? []) {
      if (ts.isMethodDeclaration(property)) {
        const key = property.name;
        const spelled = ts.isIdentifier(key) ? key.text : ts.isStringLiteralLike(key) ? key.text : undefined;
        if (spelled === name) return property;
        continue;
      }
      if (ts.isPropertyAssignment(property)) {
        const key = property.name;
        const spelled = ts.isIdentifier(key) ? key.text : ts.isStringLiteralLike(key) ? key.text : undefined;
        if (spelled === name) return functionOf(ctx, property.initializer, depth + 1);
        continue;
      }
      if (ts.isShorthandPropertyAssignment(property) && property.name.text === name) {
        return functionOf(ctx, property.name, depth + 1);
      }
    }
    return undefined;
  }
  return undefined;
};

/**
 * The identifier a function-like declaration is reached by: the declaration's
 * own name, or the binding an arrow/function expression is assigned to.
 */
const functionSymbolOf = (ctx: ProveContext, node: Node): import('typescript').Symbol | undefined => {
  const { ts, checker } = ctx;
  if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) {
    return node.name ? ctx.canonical(checker.getSymbolAtLocation(node.name)) : undefined;
  }
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
    const parent = node.parent;
    if (parent && ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) {
      return ctx.canonical(checker.getSymbolAtLocation(parent.name));
    }
    if (parent && ts.isPropertyAssignment(parent) && ts.isIdentifier(parent.name)) {
      return ctx.canonical(checker.getSymbolAtLocation(parent.name));
    }
  }
  return undefined;
};

/** A node that DECLARES the identifier rather than using it. */
const declaresName = (ctx: ProveContext, node: import('typescript').Identifier): boolean => {
  const { ts } = ctx;
  const parent = node.parent;
  if (!parent) return false;
  if (
    (ts.isVariableDeclaration(parent) ||
      ts.isFunctionDeclaration(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isPropertyAssignment(parent) ||
      ts.isParameter(parent) ||
      ts.isBindingElement(parent) ||
      ts.isPropertyDeclaration(parent)) &&
    parent.name === node
  ) {
    return true;
  }
  return false;
};

/**
 * True when nothing in this file can run the function: no other reference
 * resolves to it and it is not exported. A write inside such a body cannot
 * happen, so it does not decide what a member holds at a call.
 */
const unreferencedFunction = (ctx: ProveContext, fn: Node): boolean => {
  const { ts, checker, canonical } = ctx;
  const symbol = functionSymbolOf(ctx, fn);
  if (!symbol) return false;
  if (
    (fn as { modifiers?: readonly import('typescript').ModifierLike[] }).modifiers?.some(
      (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
    )
  ) {
    return false;
  }
  const source = fn.getSourceFile();
  let referenced = false;
  const visit = (node: Node): void => {
    if (referenced) return;
    if (ts.isIdentifier(node) && !declaresName(ctx, node) && canonical(checker.getSymbolAtLocation(node)) === symbol) {
      referenced = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return !referenced;
};

/** The nearest function-like ancestor of `node`, when there is one. */
const enclosingFunctionLike = (ctx: ProveContext, node: Node): Node | undefined => {
  const { ts } = ctx;
  let current: Node | undefined = node.parent;
  while (current) {
    if (
      ts.isFunctionDeclaration(current) ||
      ts.isFunctionExpression(current) ||
      ts.isArrowFunction(current) ||
      ts.isMethodDeclaration(current) ||
      ts.isGetAccessorDeclaration(current) ||
      ts.isSetAccessorDeclaration(current) ||
      ts.isConstructorDeclaration(current) ||
      ts.isClassStaticBlockDeclaration(current)
    ) {
      return current;
    }
    current = current.parent;
  }
  return undefined;
};

/**
 * The symbols that denote the SAME object as `receiver`: the binding itself and
 * every `const alias = holder` the file spells. A write through the alias writes
 * the object, so the member's value changes just the same.
 */
const aliasFamilyOf = (ctx: ProveContext, receiver: Expression): Set<import('typescript').Symbol> => {
  const { ts, checker, canonical, unwrapped } = ctx;
  const family = new Set<import('typescript').Symbol>();
  const base = unwrapped(receiver);
  if (!ts.isIdentifier(base)) return family;
  const root = canonical(checker.getSymbolAtLocation(base));
  if (!root) return family;
  family.add(root);
  const source = receiver.getSourceFile();
  for (let round = 0; round < 4; round += 1) {
    const before = family.size;
    const scan = (node: Node): void => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
        const init = unwrapped(node.initializer);
        const source_ = ts.isIdentifier(init) ? canonical(checker.getSymbolAtLocation(init)) : undefined;
        const alias = canonical(checker.getSymbolAtLocation(node.name));
        if (source_ && alias && family.has(source_)) family.add(alias);
      }
      ts.forEachChild(node, scan);
    };
    scan(source);
    if (family.size === before) break;
  }
  return family;
};

/**
 * True when a write that can EXECUTE targets `receiver.name`: the member then
 * holds a value this analysis cannot name. A write inside a function nobody can
 * call never runs, so it decides nothing (`function unused() { holder.run =
 * render }` is the published RC1 shape). A write through an alias of the
 * receiver is the same write.
 */
const memberWritten = (ctx: ProveContext, receiver: Expression, name: string): boolean => {
  const { ts, checker, canonical, unwrapped } = ctx;
  const family = aliasFamilyOf(ctx, receiver);
  const source = receiver.getSourceFile();
  let written = false;
  const visit = (node: Node): void => {
    if (written) return;
    const target =
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
        ? node.left
        : ts.isDeleteExpression(node)
          ? node.expression
          : undefined;
    if (target && (ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target))) {
      const spelled = ts.isPropertyAccessExpression(target)
        ? target.name.text
        : ts.isStringLiteralLike(target.argumentExpression)
          ? target.argumentExpression.text
          : undefined;
      if (spelled === name) {
        const owner = unwrapped(target.expression);
        // The same binding (or an alias of it) when both sides are identifiers;
        // a longer chain (`state.holder.run`) leaves only the name to match on.
        const sameObject =
          family.size === 0 ||
          !ts.isIdentifier(owner) ||
          family.has(canonical(checker.getSymbolAtLocation(owner)) as import('typescript').Symbol);
        if (sameObject) {
          const fn = enclosingFunctionLike(ctx, node);
          if (!fn || !unreferencedFunction(ctx, fn)) written = true;
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return written;
};

/**
 * True when an assignment, an update expression or a destructuring write targets
 * the binding itself. `let launch = () => safe; launch = render;` holds two
 * values, so the initializer says nothing about the function a call runs.
 */
const bindingWritten = (ctx: ProveContext, identifier: import('typescript').Identifier): boolean => {
  const { ts, checker, canonical } = ctx;
  const symbol = canonical(checker.getSymbolAtLocation(identifier));
  if (!symbol) return false;
  const source = identifier.getSourceFile();
  let written = false;
  const namesIt = (node: Node): boolean =>
    ts.isIdentifier(node) && !declaresName(ctx, node) && canonical(checker.getSymbolAtLocation(node)) === symbol;
  const visit = (node: Node): void => {
    if (written) return;
    if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
      const left = node.left;
      if (namesIt(left) || (ts.isArrayLiteralExpression(left) && left.elements.some(namesIt)) || (ts.isObjectLiteralExpression(left) && left.properties.some((property) => ts.isShorthandPropertyAssignment(property) && namesIt(property.name)))) {
        written = true;
        return;
      }
    }
    if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) && namesIt(node.operand)) {
      written = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return written;
};

/**
 * Whether a call may run `stampFn` before the key binding is initialized.
 *
 * `yes` is a call this file proves reaches the closure. `no` is a call to a
 * DIFFERENT function: another local declaration, an import, a parameter, or a
 * member whose literal spells something else and which nothing overwrites.
 * `unknown` is everything else - a member some write can replace, `.bind()`,
 * a conditional, a call result - because an unprovable target cannot rule the
 * closure out.
 */
const callsStampFn = (ctx: ProveContext, callee: Expression, stampFn: Node): 'yes' | 'no' | 'unknown' => {
  const { ts, checker, canonical, unwrapped } = ctx;
  const inner = unwrapped(callee);
  const resolved = functionOf(ctx, inner);
  // A member: the value its literal spells only counts when nothing writes it.
  if (ts.isPropertyAccessExpression(inner) || ts.isElementAccessExpression(inner)) {
    if (resolved === stampFn) return 'yes';
    if (!resolved) return 'unknown';
    const name = ts.isPropertyAccessExpression(inner)
      ? inner.name.text
      : ts.isStringLiteralLike(inner.argumentExpression)
        ? inner.argumentExpression.text
        : undefined;
    return name !== undefined && memberWritten(ctx, inner.expression, name) ? 'unknown' : 'no';
  }
  // A direct reference to the closure, by symbol.
  if (resolved === stampFn) return 'yes';
  // A binding some write replaces holds more than one value: the initializer is
  // not what the call runs, and `functionOf` reads the initializer.
  if (ts.isIdentifier(inner) && bindingWritten(ctx, inner)) return 'unknown';
  // A value with no call signature cannot be the closure: `retryId(key)` is an
  // ID factory, not the stamping function.
  const type = checker.getTypeAtLocation(inner);
  const loose = type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown);
  if (!loose && type.getCallSignatures().length === 0) return 'no';
  // A proven different function.
  if (resolved) return 'no';
  // A binding declared in THIS file that resolves to no function literal could
  // still hold the closure (a conditional, a hoisted `var`); an import, a
  // parameter or a value from another module is a different function.
  if (ts.isIdentifier(inner)) {
    const source = inner.getSourceFile();
    const symbol = canonical(checker.getSymbolAtLocation(inner));
    let local = false;
    for (const declaration of symbol?.declarations ?? []) {
      if (!ts.isVariableDeclaration(declaration) || !declaration.initializer) continue;
      const init = unwrapped(declaration.initializer);
      // A builder call yields an ID or an ID factory, never the stamping
      // function: `retryId(key)` cannot run the closure.
      const helper = ts.isCallExpression(init) && !init.questionDotToken ? ctx.resolveHelper(init.expression) : undefined;
      if (helper && BUILDER_HELPERS.has(helper)) return 'no';
      if (declaration.getSourceFile() === source) local = true;
    }
    const declaredHere =
      local ||
      symbol?.declarations?.some(
        (declaration) => declaration.getSourceFile() === source && (ts.isFunctionDeclaration(declaration) || ts.isBindingElement(declaration)),
      ) === true;
    return declaredHere ? 'unknown' : 'no';
  }
  return 'unknown';
};

/**
 * Why a key binding may not be initialized when the stamp runs. The E2E lane
 * keeps the stamp and would throw a ReferenceError from the temporal dead
 * zone while production strips the stamp and renders - two behaviours. The
 * narrow proof: same scope requires declaration before the stamp; a binding
 * captured by a nested function requires no call of that function before the
 * declaration, where the CALL is matched to the function it denotes.
 */
const keyInitRefusal = (ctx: ProveContext, stamp: Node, binding: Node): string | undefined => {
  const { ts } = ctx;
  const source = stamp.getSourceFile();
  if (ts.isParameter(binding as Node)) return undefined;
  let decl: Node = binding;
  if (ts.isBindingElement(binding as Node)) {
    decl = (binding as Node).parent.parent; // ObjectBindingPattern -> VariableDeclaration | Parameter
    if (ts.isParameter(decl)) return undefined;
  }
  const declPos = decl.getStart(source);
  const stampPos = stamp.getStart(source);
  const stampFn = enclosingFunction(ts, stamp);
  const declFn = enclosingFunction(ts, decl);
  if (stampFn !== declFn) {
    const name = functionNameOf(ts, stampFn);
    if (name) {
      const declBody = (declFn as { body?: Node }).body ?? declFn;
      /**
       * True when the expression mentions the closure ANYWHERE - a direct
       * reference, a member that holds it, a call inside a callback literal.
       * Matching is by the function the checker resolves, never by the name it
       * is spelled with: `holder.run` holding `render` is `render`, while an
       * independent method that happens to be called `render` is not.
       */
      const mentionsClosure = (node: Node, depth = 0): boolean => {
        if (depth > MAX_DEPTH) return false;
        if ((ts.isIdentifier(node) || ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && functionOf(ctx, node as Expression) === stampFn) {
          return true;
        }
        let found = false;
        ts.forEachChild(node, (child) => {
          if (!found && mentionsClosure(child, depth + 1)) found = true;
        });
        return found;
      };
      // An object, not a local: the assignments happen inside `visit`, and a
      // narrowed local would read as the initializer after the walk.
      const state: { verdict: 'no' | 'maybe' | 'yes' } = { verdict: 'no' };
      const visit = (n: Node): void => {
        if (state.verdict === 'yes') return;
        if (ts.isCallExpression(n) && n.getStart(source) < declPos) {
          // The callee is the closure itself, or a target this file cannot name:
          // a member some write replaces, `.bind()`, a conditional, a call
          // result. An unprovable target cannot rule the closure out.
          const target = callsStampFn(ctx, n.expression, stampFn);
          if (target === 'yes') {
            state.verdict = 'yes';
            return;
          }
          if (target === 'unknown') state.verdict = 'maybe';
          // … or the closure PASSED INTO another call (`invoke(render)`): a
          // synchronous callback runs it just the same, and the narrow
          // contract cannot prove when - so any early argument reference
          // refuses.
          if (n.arguments.some((argument) => mentionsClosure(argument))) {
            state.verdict = 'yes';
            return;
          }
        }
        ts.forEachChild(n, visit);
      };
      visit(declBody as Node);
      if (state.verdict === 'yes') {
        return `the stamp sits inside "${name}", which is called before the key binding is initialized - the E2E lane would throw a ReferenceError from the temporal dead zone while production strips the stamp; pass the prepared key as a parameter (function ${name}(key: string), called as ${name}(key)) so the key exists before the stamp runs`;
      }
      if (state.verdict === 'maybe') {
        return `the stamp sits inside "${name}", and a call before the key binding is initialized goes through a member, an alias, a branch or bind(), so this build cannot prove it does not run "${name}" first; the E2E lane would throw a ReferenceError from the temporal dead zone while production strips the stamp - pass the prepared key as a parameter (function ${name}(key: string), called as ${name}(key))`;
      }
      return undefined;
    }
    if (declPos < stampFn.getStart(source)) return undefined;
    return 'the key binding is captured by a function that may run before the binding is initialized; initialize the key before the call or pass it as a parameter';
  }
  if (declPos > stampPos) {
    return 'the key binding is declared after the stamp - reading it hits the temporal dead zone in the E2E lane while production strips the stamp; move the declaration above the element';
  }
  return undefined;
};

/** `k.trim()` where `k` resolves to one of the key symbols. */
const isTrimCallOn = (ctx: ProveContext, e: Node, symbols: ReadonlySet<Symbol>): boolean => {
  const { ts, checker, canonical } = ctx;
  return (
    ts.isCallExpression(e) &&
    !e.questionDotToken &&
    ts.isPropertyAccessExpression(e.expression) &&
    e.expression.name.text === 'trim' &&
    ts.isIdentifier(e.expression.expression) &&
    (() => {
      const s = canonical(checker.getSymbolAtLocation(e.expression.expression as import('typescript').Identifier));
      return !!s && symbols.has(s);
    })()
  );
};

const isEmptyStringLiteral = (ts: Ts, n: Node): boolean => ts.isStringLiteralLike(n) && n.text === '';

/**
 * A key-guard test the strict build recognizes: a disjunction containing a
 * whitespace-aware emptiness check on the key (`!k.trim()`, `k.trim() === ''`,
 * `k.trim().length === 0`). `k === ''` alone is NOT sufficient - it misses
 * whitespace-only keys, which the factory also rejects.
 */
const isSufficientKeyTest = (ctx: ProveContext, test: Node, symbols: ReadonlySet<Symbol>): boolean => {
  const { ts } = ctx;
  const disjuncts: Node[] = [];
  const collect = (n: Node): void => {
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.BarBarToken) {
      collect(n.left);
      collect(n.right);
    } else if (ts.isParenthesizedExpression(n)) {
      collect(n.expression);
    } else {
      disjuncts.push(n);
    }
  };
  collect(test);
  return disjuncts.some((d) => {
    if (ts.isPrefixUnaryExpression(d) && d.operator === ts.SyntaxKind.ExclamationToken) {
      return isTrimCallOn(ctx, d.operand, symbols);
    }
    if (
      ts.isBinaryExpression(d) &&
      (d.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken || d.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken)
    ) {
      const l = d.left;
      const r = d.right;
      if (isEmptyStringLiteral(ts, r) && isTrimCallOn(ctx, l, symbols)) return true;
      if (isEmptyStringLiteral(ts, l) && isTrimCallOn(ctx, r, symbols)) return true;
      const lengthZero = (n: Node): boolean => ts.isNumericLiteral(n) && n.text === '0';
      if (lengthZero(r) && ts.isPropertyAccessExpression(l) && l.name.text === 'length' && isTrimCallOn(ctx, l.expression, symbols)) return true;
      if (lengthZero(l) && ts.isPropertyAccessExpression(r) && r.name.text === 'length' && isTrimCallOn(ctx, r.expression, symbols)) return true;
    }
    return false;
  });
};

/**
 * True when an explicit guard the strict build can recognize runs before the
 * stamp and throws/returns on an empty or whitespace-only key. The guard is
 * app code, so it runs in BOTH modes - that is what keeps key validation
 * parity when the stamp (and the factory's own runtime check) is stripped in
 * production.
 */
/**
 * A finiteness guard disjunct on one of the key symbols. Only the NEGATED
 * form counts - `!Number.isFinite(x)` or `Number.isFinite(x) === false` - because
 * the guard's branch must run when the value is INVALID. A bare positive
 * `Number.isFinite(x)` disjunct throws on finite values and lets NaN through:
 * wrong polarity, not a guard.
 */
const isFiniteTest = (ctx: ProveContext, test: Node, symbols: ReadonlySet<Symbol>): boolean => {
  const { ts, checker, canonical } = ctx;
  const isFiniteCallOn = (e: Node): boolean =>
    ts.isCallExpression(e) &&
    !e.questionDotToken &&
    ts.isPropertyAccessExpression(e.expression) &&
    e.expression.name.text === 'isFinite' &&
    ts.isIdentifier(e.expression.expression) &&
    isGlobalBinding(ctx, e.expression.expression, 'Number') &&
    e.arguments.length === 1 &&
    ts.isIdentifier(e.arguments[0]) &&
    (() => {
      const s = canonical(checker.getSymbolAtLocation(e.arguments[0] as import('typescript').Identifier));
      return !!s && symbols.has(s);
    })();
  const disjuncts: Node[] = [];
  const collect = (n: Node): void => {
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.BarBarToken) {
      collect(n.left);
      collect(n.right);
    } else if (ts.isParenthesizedExpression(n)) {
      collect(n.expression);
    } else {
      disjuncts.push(n);
    }
  };
  collect(test);
  return disjuncts.some((d) => {
    let e: Node = d;
    let negated = false;
    if (ts.isPrefixUnaryExpression(e) && e.operator === ts.SyntaxKind.ExclamationToken) {
      negated = true;
      e = e.operand;
    } else if (
      ts.isBinaryExpression(e) &&
      (e.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken || e.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken)
    ) {
      // `false` is a keyword token, not an identifier.
      const isFalse = (n: Node): boolean => n.kind === ts.SyntaxKind.FalseKeyword;
      const falseSide = isFalse(e.left) ? e.left : isFalse(e.right) ? e.right : undefined;
      if (falseSide) {
        negated = true;
        e = falseSide === e.left ? e.right : e.left;
      }
    }
    return negated && isFiniteCallOn(e);
  });
};

const findGuardWhere = (
  ctx: ProveContext,
  stamp: Node,
  symbols: ReadonlySet<Symbol>,
  testOk: (test: Node, symbols: ReadonlySet<Symbol>) => boolean,
): boolean => {
  const { ts } = ctx;
  const source = stamp.getSourceFile();
  const stampPos = stamp.getStart(source);
  // Containers whose statements provably run before the stamp: the bodies of the
  // functions enclosing the stamp (innermost last) and the module top level
  // (evaluated before any function is called). Nested function bodies inside
  // those containers are skipped - their guards do not necessarily run first.
  const containers: Node[] = [];
  let fn: Node | undefined = enclosingFunction(ts, stamp);
  while (fn && fn !== source) {
    containers.push(((fn as { body?: Node }).body ?? fn) as Node);
    fn = fn.parent;
    while (fn && fn !== source && !ts.isFunctionLike(fn as never)) fn = fn.parent;
  }
  containers.push(source);
  let found = false;
  const visit = (root: Node): void => {
    const walk = (node: Node): void => {
      if (found) return;
      if (ts.isIfStatement(node) && node.getStart(source) < stampPos) {
        const hit = referencesSymbol(ctx, node.expression, symbols) && testOk(node.expression, symbols);
        if (hit) {
          // The guard must be UNCONDITIONAL: only blocks between the if and
          // its container root. A guard nested in another `if` (or a loop, a
          // try) may never run, so it proves nothing.
          let p: Node | undefined = node.parent;
          let unconditional = true;
          while (p && p !== root) {
            if (!ts.isBlock(p) && !ts.isSourceFile(p)) {
              unconditional = false;
              break;
            }
            p = p.parent;
          }
          if (unconditional) {
            const then = node.thenStatement;
            const last = ts.isBlock(then) && then.statements.length ? then.statements[then.statements.length - 1] : then;
            if (ts.isThrowStatement(last) || ts.isReturnStatement(last)) found = true;
          }
        }
      }
      if (node !== root && ts.isFunctionLike(node as never)) return;
      ts.forEachChild(node, walk);
    };
    walk(root);
  };
  for (const container of containers) {
    if (found) break;
    visit(container);
  }
  return found;
};

/** A whitespace-aware emptiness guard (`if (!key.trim()) throw …`) before the stamp. */
export const findKeyGuard = (ctx: ProveContext, stamp: Node, symbols: ReadonlySet<Symbol>): boolean =>
  findGuardWhere(ctx, stamp, symbols, (test, syms) => isSufficientKeyTest(ctx, test, syms));

/** A negated finiteness guard (`if (!Number.isFinite(x)) throw …`) before the stamp. */
export const findFiniteGuard = (ctx: ProveContext, stamp: Node, symbols: ReadonlySet<Symbol>): boolean =>
  findGuardWhere(ctx, stamp, symbols, (test, syms) => isFiniteTest(ctx, test, syms));

/** The key rule a factory applies at runtime (mirrors builder.ts / the emitted keyCodec encoder). */
export type KeyRule = { kind: 'factory' } | { kind: 'bare' } | { kind: 'codec'; types: readonly string[] };

/** Validates one literal key segment against the rule; returns the refusal reason or undefined. */
export const validateLiteralKey = (rule: KeyRule, value: string | number, segment?: string): string | undefined => {
  if (rule.kind === 'bare') return undefined;
  if (rule.kind === 'codec') {
    const seg = segment ?? rule.types[0];
    if (seg === 'string' && typeof value !== 'string') return `key segment must be a string, got ${typeof value}`;
    if (seg === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) return 'key segment must be a finite number';
    return undefined;
  }
  // factory: assertNonEmptyString - '' and whitespace-only strings throw at runtime
  if (typeof value === 'string' && (value === '' || !value.trim())) {
    return 'the key is empty or whitespace-only, which the factory rejects at runtime';
  }
  return undefined;
};

const typeIncludesString = (ts: Ts, type: Type): boolean => {
  if (type.flags & (ts.TypeFlags.String | ts.TypeFlags.StringLiteral)) return true;
  return type.isUnion() && type.types.some((part) => typeIncludesString(ts, part));
};

const typeIsExactly = (ts: Ts, type: Type, kind: 'string' | 'number'): boolean => {
  const flags = kind === 'string' ? ts.TypeFlags.String | ts.TypeFlags.StringLiteral : ts.TypeFlags.Number | ts.TypeFlags.NumberLiteral;
  const other = kind === 'string' ? ts.TypeFlags.Number | ts.TypeFlags.NumberLiteral : ts.TypeFlags.String | ts.TypeFlags.StringLiteral;
  if (type.flags & flags) return (type.flags & other) === 0;
  if (type.isUnion()) return type.types.every((part) => typeIsExactly(ts, part, kind));
  return false;
};

/** The codec segment types of a generated `keys.*` member, read from its emitted encoder call. */
const codecTypesOf = (ts: Ts, checker: Checker, chain: Expression): readonly string[] | undefined => {
  let leaf: Node = chain;
  while (ts.isCallExpression(leaf) || ts.isPropertyAccessExpression(leaf) || ts.isElementAccessExpression(leaf)) {
    leaf = (leaf as { expression: Node }).expression;
  }
  // The LEAF segment name is the FIRST one met walking from the outside in
  // (`keys.app.beta(...)` -> `beta`). Keeping the last assigned name instead
  // resolved the shared namespace (`app`) and read the first encoder found
  // there - the wrong scheme for every sibling.
  let nameNode: Node | undefined;
  let current: Node = chain;
  while (true) {
    if (ts.isCallExpression(current)) { current = current.expression; continue; }
    if (ts.isPropertyAccessExpression(current)) {
      if (nameNode === undefined) nameNode = current.name;
      current = current.expression;
      continue;
    }
    if (ts.isElementAccessExpression(current)) {
      const arg = current.argumentExpression;
      if (nameNode === undefined && ts.isStringLiteralLike(arg)) nameNode = arg;
      current = current.expression;
      continue;
    }
    break;
  }
  if (!nameNode) return undefined;
  const symbol = checker.getSymbolAtLocation(nameNode as import('typescript').Node);
  for (const decl of symbol?.declarations ?? []) {
    if (ts.isPropertyAssignment(decl) && decl.initializer) {
      let types: string[] | undefined;
      const visit = (n: Node): void => {
        if (types) return;
        if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'encodeKeyV1' && n.arguments.length >= 2) {
          const arr = n.arguments[1];
          if (ts.isArrayLiteralExpression(arr)) {
            const parts = arr.elements.map((el) => (ts.isStringLiteralLike(el) ? el.text : undefined));
            if (parts.every((p) => p === 'string' || p === 'number')) types = parts as string[];
          }
        }
        ts.forEachChild(n, visit);
      };
      visit(decl.initializer);
      if (types) return types;
    }
  }
  return undefined;
};

/** The key rule of a `defineTestId(..., options)` factory declaration, read from its literal options. */
const ruleFromDefineTestIdOptions = (ts: Ts, call: import('typescript').CallExpression): KeyRule => {
  // The emitted `ids.*` factory takes ONE key - the already-encoded string for
  // a keyCodec entry; the codec itself is enforced at the `keys.*` encoder call
  // (handled by keyRuleForCallee's keys branch), not here.
  const opts = call.arguments.length >= 2 ? call.arguments[1] : undefined;
  if (!opts || !ts.isObjectLiteralExpression(opts)) return { kind: 'factory' };
  for (const prop of opts.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    const name = ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name) ? prop.name.text : undefined;
    if (name === 'type' && ts.isStringLiteralLike(prop.initializer) && prop.initializer.text === 'bare') return { kind: 'bare' };
  }
  return { kind: 'factory' };
};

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

  /**
   * A const identifier bound to a codec-encoder call (`keys.items.row('BTC', 42)`):
   * the encoder validated arity and segment types, so the encoded key is valid
   * by construction. Returns undefined when the binding is not a codec call, the
   * verdict otherwise (a refusal names the bad segment).
   */
  const codecConstVerdict = (id: import('typescript').Identifier, depth: number): ProveVerdict | undefined => {
    if (depth > MAX_DEPTH) return undefined;
    const symbol = canonical(checker.getSymbolAtLocation(id));
    for (const decl of symbol?.declarations ?? []) {
      if (ts.isVariableDeclaration(decl) && decl.initializer && (decl.parent.flags & ts.NodeFlags.Const) !== 0) {
        const init = unwrapped(decl.initializer);
        if (ts.isCallExpression(init) && !init.questionDotToken) {
          const rule = keyRuleForCallee(init.expression);
          if (rule.kind === 'codec') return proveKeyArgs(init.arguments, depth + 1, rule, init);
        }
        if (ts.isIdentifier(init)) return codecConstVerdict(init, depth + 1);
      }
    }
    return undefined;
  };

  /** A key inside a factory call: a validated literal, or a proven local binding/parameter. */
  const proveKey = (expr: Expression, depth: number, rule: KeyRule, segment?: string): ProveVerdict => {
    if (depth > MAX_DEPTH) return refuse(expr, 'the expression is nested too deeply to prove');
    const node = unwrapped(expr);
    if (isLiteral(ts, node)) {
      const value = ts.isStringLiteralLike(node) ? node.text : ts.isNumericLiteral(node) ? Number(node.text) : undefined;
      if (value !== undefined) {
        const reason = validateLiteralKey(rule, value, segment);
        if (reason) return refuse(node, `statically invalid key: ${reason} - the E2E lane would throw while production strips the stamp`);
      }
      return { ok: true };
    }
    if (ts.isIdentifier(node)) {
      const binding = localBindingOf(ctx, node);
      if (!binding) {
        return refuse(node, `"${textOf(node)}" does not resolve to a local binding or parameter; pass a literal or a local value`);
      }
      const type = checker.getTypeAtLocation(node);
      if (!isPrimitiveKeyType(ts, type)) {
        return refuse(
          node,
          `"${textOf(node)}" has type "${checker.typeToString(type)}", which is not a supported primitive key type (string | number | boolean); validate the key explicitly before the stamp`,
        );
      }
      const initReason = keyInitRefusal(ctx, expr, binding as Node);
      if (initReason) return refuse(node, initReason);
      // A guard can only prove the value that reaches the stamp when the
      // binding is IMMUTABLE: a `let` reassigned after the check, or a
      // parameter that is assigned anywhere in its function, would ship a
      // different, unguarded value. Guards also match by SYMBOL (below), so a
      // shadowed or different binding's guard never counts for this key.
      const keySymbols = keySymbolsOf(ctx, node, 0);
      // Every symbol the guard may test must be immutable: `const key = raw`
      // adds raw's symbol, and a reassigned `raw` would change the value after
      // its own guard ran.
      const immutable = keySymbols.size > 0 && [...keySymbols].every((s) => isImmutableSymbol(ctx, s));
      // A const bound to a literal is statically known: validate the literal
      // directly instead of asking for a runtime guard.
      const literal = constLiteralOf(ctx, node, 0);
      if (literal !== undefined) {
        const reason = validateLiteralKey(rule, literal, segment);
        if (reason) return refuse(node, `statically invalid key: ${reason} - the E2E lane would throw while production strips the stamp`);
        return { ok: true };
      }
      if (rule.kind === 'codec' && segment !== undefined) {
        const want = segment === 'string' ? 'string' : 'number';
        if (!typeIsExactly(ts, type, want)) {
          return refuse(
            node,
            `"${textOf(node)}" has type "${checker.typeToString(type)}", but this codec segment requires exactly ${want} - the E2E lane would throw on a mismatched value while production strips the stamp`,
          );
        }
        // A dynamic number segment admits NaN/Infinity, which the codec encoder
        // rejects at runtime (E2E only once the stamp is stripped): require a
        // recognizable NEGATED finiteness guard (`if (!Number.isFinite(x)) throw`)
        // on the same immutable binding, so the check runs in BOTH modes.
        if (want === 'number') {
          if (!immutable) {
            return refuse(
              node,
              `"${textOf(node)}" is reassignable, so a finiteness guard cannot prove the number that reaches the stamp; make the segment a const or an unassigned parameter and guard it before the stamp`,
            );
          }
          if (!findFiniteGuard(ctx, expr, keySymbols)) {
            return refuse(
              node,
              `"${textOf(node)}" is a dynamic number key segment whose finiteness cannot be proven statically (a number type admits NaN and Infinity, which the codec rejects at runtime in the E2E lane only) - guard it before the stamp (e.g. if (!Number.isFinite(${node.text})) throw new Error(...)) so the check runs in both modes`,
            );
          }
        }
      }
      // A const bound to a proven codec-encoder call is valid by construction;
      // a codec call with bad arity/segment types is refused with its own reason.
      if (rule.kind === 'factory') {
        const codec = codecConstVerdict(node, 0);
        if (codec) return codec;
      }
      if (rule.kind === 'factory' && typeIncludesString(ts, type)) {
        if (!immutable) {
          return refuse(
            node,
            `"${textOf(node)}" is reassignable, so a guard cannot prove the value that reaches the stamp; make the key a const or an unassigned parameter and validate it before the stamp`,
          );
        }
        if (!findKeyGuard(ctx, expr, keySymbols)) {
          return refuse(
            node,
            `"${textOf(node)}" is a dynamic key whose validity the factory checks at runtime in the E2E lane only; the strict build removes the stamp and with it that check - validate explicitly before the stamp with an UNCONDITIONAL guard (e.g. if (!${node.text}.trim()) throw new Error(...)) so the check runs in both modes`,
          );
        }
      }
      return { ok: true };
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

  const proveKeyArgs = (args: readonly Node[], depth: number, rule: KeyRule, callNode: Node): ProveVerdict => {
    for (const arg of args) {
      if (ts.isSpreadElement(arg)) return refuse(arg, 'a spread argument cannot be proven; pass the key parts explicitly');
    }
    if (rule.kind === 'codec' && args.length !== rule.types.length) {
      return refuse(
        args[0] ?? args[args.length - 1] ?? callNode,
        `key arity ${args.length} does not match the codec arity ${rule.types.length} - the E2E lane would throw while production strips the stamp`,
      );
    }
    for (let i = 0; i < args.length; i++) {
      const verdict = proveKey(args[i] as Expression, depth + 1, rule, rule.kind === 'codec' ? rule.types[i] : undefined);
      if (!verdict.ok) return verdict;
    }
    return { ok: true };
  };

  /** The key rule of a factory callee: `keys.*` carries the codec, `ids.*` and plain factories the non-empty rule. */
  const keyRuleForCallee = (callee: Expression): KeyRule => {
    const node = unwrapped(callee);
    const path = staticChainPath(ts, node);
    if (path && ctx.isGeneratedRegistryRoot(node) && ctx.generatedRootExportName?.(node) === 'keys') {
      const types = codecTypesOf(ts, checker, node);
      if (types) return { kind: 'codec', types };
    }
    if (ts.isIdentifier(node)) {
      const symbol = canonical(checker.getSymbolAtLocation(node));
      for (const decl of symbol?.declarations ?? []) {
        if (ts.isVariableDeclaration(decl) && decl.initializer) {
          const init = unwrapped(decl.initializer);
          if (ts.isCallExpression(init) && !init.questionDotToken && resolveHelper(init.expression) === 'defineTestId') {
            return ruleFromDefineTestIdOptions(ts, init);
          }
        }
      }
    }
    return { kind: 'factory' };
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
        return proveKeyArgs(call.arguments, depth, keyRuleForCallee(callee), call);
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
            return proveKeyArgs(call.arguments, depth, ruleFromDefineTestIdOptions(ts, init), call);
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
      const path = staticChainPath(ts, callee, false);
      if (!path) {
        return refuse(
          callee,
          `"${textOf(callee)}" has a segment computed at runtime or a call inside the path; a strict build only reads a fully static registry path (ids.app.root) - resolve the member into a const before the stamp`,
        );
      }
      if (ctx.isGeneratedRegistryRoot(callee) || ctx.chainRootsAtHandwrittenRegistry(callee)) {
        return proveKeyArgs(call.arguments, depth, keyRuleForCallee(callee), call);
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
      const path = staticChainPath(ts, node, false);
      if (!path) {
        return refuse(
          node,
          `"${textOf(node)}" has a segment computed at runtime (a call or a non-literal index may run code or select an unknown leaf); a strict build only reads a fully static registry path - resolve the member into a const before the stamp`,
        );
      }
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
