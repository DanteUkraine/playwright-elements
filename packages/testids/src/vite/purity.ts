/**
 * Purity proof for a stamp argument (node-only).
 *
 * Removing a stamp deletes the expression inside it, so the only safe argument
 * is one whose evaluation has no observable effect: a literal, a read of a
 * binding, a plain data value, or a call to a pure test-id builder whose own
 * arguments are proven. Anything else - a call to user code, a property read
 * that may run a getter, an assignment, `++`, `delete` - is rejected and the
 * build fails with the offending sub-expression, because deleting it would
 * change what the application does.
 *
 * This is a proof of *deletability*, not a proof of "purity" in the abstract:
 * `card.id` reads pure-looking but may run a getter, and an argument that is
 * merely a read of a `let` binding is perfectly deletable.
 */

import type { Ts } from '../cli/tsload';

type Node = import('typescript').Node;
type Expression = import('typescript').Expression;
type Symbol = import('typescript').Symbol;
type CallExpression = import('typescript').CallExpression;

export interface PurityContext {
  readonly ts: Ts;
  readonly checker: import('typescript').TypeChecker;
  readonly unwrapped: (expression: Expression) => Expression;
  readonly resolveHelper: (expression: Expression) => string | undefined;
  readonly canonical: (symbol: Symbol | undefined) => Symbol | undefined;
  readonly isGeneratedRegistryRoot: (expression: Expression) => boolean;
  /** A chain rooted at a hand-written `sid`/`factory` registry, if the caller can tell. */
  readonly isRegistryChain?: (expression: Expression) => boolean;
  /**
   * The values the program passes for a prop: every JSX call site the analysis
   * can see, as the attribute with that name (or the spread that may carry it).
   * A component reads whatever its parent passed, so a getter built in the parent
   * reaches the child's stamp through props.
   */
  readonly propValues?: (
    identifier: import('typescript').Identifier,
    memberName: string | undefined,
  ) => readonly Expression[];
}

export type PurityVerdict =
  | { readonly ok: true }
  | { readonly ok: false; readonly node: Node; readonly reason: string };

/**
 * Package helpers that are pure builders. Their calls are deletable once every
 * argument is proven, which is what makes an inline `sid('x')` stamp legal.
 */
const PURE_HELPERS = new Set([
  'defineTestId',
  'defineTestIdScope',
  'sid',
  'factory',
  'bareFactory',
  'unsafeId',
  'ns',
  'testIdPathToValue',
]);

/**
 * `return` expressions of a function, without descending into the functions it
 * declares: the value a call can produce is what `getRow()` returns.
 */
export const returnedExpressions = (ts: Ts, node: Node): Expression[] => {
  const found: Expression[] = [];
  const walk = (current: Node): void => {
    if (current !== node && (ts.isFunctionLike(current) || ts.isClassLike(current))) return;
    if (ts.isReturnStatement(current) && current.expression) {
      found.push(current.expression);
      return;
    }
    ts.forEachChild(current, walk);
  };
  const body = (node as { body?: Node }).body;
  if (!body) return found;
  // An arrow's expression body is the value itself.
  if (!ts.isBlock(body)) {
    found.push(body as Expression);
    return found;
  }
  walk(body);
  return found;
};

/**
 * The binding a name reads.
 *
 * The name in `{ row }` owns the property symbol, not the variable, so a read of
 * it looks like an object member of no known shape: the shorthand's *value*
 * symbol is the binding the code actually evaluates.
 */
export const readSymbol = (
  ts: Ts,
  checker: import('typescript').TypeChecker,
  canonical: (symbol: Symbol | undefined) => Symbol | undefined,
  node: import('typescript').Identifier,
): Symbol | undefined => {
  const owner = node.parent;
  return canonical(
    ts.isShorthandPropertyAssignment(owner) && owner.name === node
      ? checker.getShorthandAssignmentValueSymbol(owner)
      : checker.getSymbolAtLocation(node),
  );
};

const MAX_DEPTH = 12;
const MAX_TEXT = 60;

/**
 * Calls that rewrite an object after it was built. A `const` keeps its binding,
 * but its contents can still gain an accessor: `Object.defineProperty(row, 'id',
 * { get })` left `{ id: 'w1' }` looking like plain data while the read ran
 * `mark()`, so production printed Before and the E2E lane Read.
 */
const MUTATORS = new Set([
  'Object.defineProperty',
  'Object.defineProperties',
  'Object.assign',
  'Object.setPrototypeOf',
  'Reflect.defineProperty',
  'Reflect.set',
  'Reflect.deleteProperty',
]);

export interface MutationTrackerContext {
  readonly ts: Ts;
  readonly checker: import('typescript').TypeChecker;
  readonly canonical: (symbol: Symbol | undefined) => Symbol | undefined;
  readonly unwrapped: (expression: Expression) => Expression;
}

export interface MutationFilter {
  /**
   * A write whose member key is statically known and passes this test does not
   * count as a mutation. The stamp proof passes no filter (any write can install
   * a getter); the JSX-spread check passes one that ignores writes to keys other
   * than the policed attribute (`attrs.title = 'updated'` cannot add it).
   * `write` is the write itself - the assigned member expression, or the whole
   * keyed-mutator call - so the filter can compare the write's member chain with
   * the chain of the value being proven (`box.attrs = …` replaces the spread
   * object outright and is never safe).
   */
  readonly keyIsSafe?: (key: string | undefined, write: Node) => boolean;
}

export interface MutationTracker {
  /**
   * The write the program makes into the object bound to this symbol, if any:
   * a member assignment (`attrs[key] = v`), a `delete`, an `++`/`--`, or a
   * mutator call - through the binding itself, an alias of it at any depth
   * (`const a = row; const b = a; Object.defineProperty(b, 'id', …)`), or a
   * local function the object is passed to - so the node is what a diagnostic
   * can point at. `declaration` is any declaration of the symbol (a variable,
   * a class for a post-declaration `C[Symbol.hasInstance] = …`).
   */
  readonly mutationOf: (
    symbol: Symbol,
    declaration: Node,
    filter?: MutationFilter,
  ) => Node | undefined;
}

/** Mutators whose second argument is the property key being written. */
const KEYED_MUTATORS = new Set(['Object.defineProperty', 'Reflect.defineProperty', 'Reflect.set']);

/** Tracks writes into a const's object across the whole source file, aliases included. */
export const createMutationTracker = (context: MutationTrackerContext): MutationTracker => {
  const { ts, checker, canonical, unwrapped } = context;
  // Cached per filter: the keyed filter decides which writes count, so two
  // callers with different filters must not share a verdict.
  const mutatedByFilter = new Map<MutationFilter | undefined, Map<Symbol, Node | undefined>>();
  const aliasSets = new Map<Symbol, Set<Symbol>>();
  const mutatingParamsByFilter = new Map<MutationFilter | undefined, Map<import('typescript').SourceFile, Map<Symbol, Set<number>>>>();

  const mutatedCache = (filter: MutationFilter | undefined): Map<Symbol, Node | undefined> => {
    let cache = mutatedByFilter.get(filter);
    if (!cache) mutatedByFilter.set(filter, (cache = new Map()));
    return cache;
  };

  /** The statically known key of a key expression: a literal, a const bound to one, or a `Symbol` member read. */
  const staticKeyArg = (node: Expression): string | undefined => {
    const key = unwrapped(node);
    if (ts.isStringLiteralLike(key) || ts.isNoSubstitutionTemplateLiteral(key) || ts.isNumericLiteral(key)) {
      return key.text;
    }
    // `Symbol.hasInstance` and `Symbol['hasInstance']` name the same well-known key.
    if (ts.isPropertyAccessExpression(key) && !key.questionDotToken && key.expression.getText() === 'Symbol') {
      return key.name.text;
    }
    if (ts.isElementAccessExpression(key) && key.expression.getText() === 'Symbol' && key.argumentExpression) {
      return staticKeyArg(key.argumentExpression);
    }
    if (ts.isIdentifier(key)) {
      const declaration = canonical(checker.getSymbolAtLocation(key))?.valueDeclaration;
      if (
        declaration &&
        ts.isVariableDeclaration(declaration) &&
        declaration.initializer &&
        (ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const) !== 0
      ) {
        return staticKeyArg(declaration.initializer);
      }
    }
    return undefined;
  };

  /** The statically known key of a member: `obj.name`, `obj['name']`, `obj[constKey]`. */
  const staticMemberKey = (node: Expression): string | undefined => {
    const target = unwrapped(node);
    if (ts.isPropertyAccessExpression(target)) return target.name.text;
    if (ts.isElementAccessExpression(target) && target.argumentExpression) return staticKeyArg(target.argumentExpression);
    return undefined;
  };

  /**
   * The bindings that hold the same object, in both directions: `const alias =
   * row` and `const b = a` (where `a` holds row's object) all reach the object
   * `row` is bound to, so a write through any of them (`Object.defineProperty(b,
   * 'id', { get })`) is a write into `row`'s object too. The alias graph is a
   * connected component, computed to a fixpoint because the declarations can
   * appear in any order.
   */
  const aliasesOf = (symbol: Symbol, declaration: Node): Set<Symbol> => {
    const cached = aliasSets.get(symbol);
    if (cached) return cached;
    const set = new Set<Symbol>([symbol]);
    const file = declaration.getSourceFile();
    let changed = true;
    while (changed) {
      changed = false;
      const walk = (node: Node): void => {
        if (ts.isVariableDeclaration(node) && node.initializer && ts.isIdentifier(node.name)) {
          const init = unwrapped(node.initializer);
          if (ts.isIdentifier(init)) {
            const initSymbol = canonical(checker.getSymbolAtLocation(init));
            const nameSymbol = canonical(checker.getSymbolAtLocation(node.name));
            if (initSymbol && nameSymbol && initSymbol !== nameSymbol) {
              if (set.has(initSymbol) && !set.has(nameSymbol)) {
                set.add(nameSymbol);
                changed = true;
              } else if (set.has(nameSymbol) && !set.has(initSymbol)) {
                set.add(initSymbol);
                changed = true;
              }
            }
          }
        }
        ts.forEachChild(node, walk);
      };
      walk(file);
    }
    aliasSets.set(symbol, set);
    return set;
  };

  /** The root identifier of a member chain: `box.attrs[key]` roots at `box`. */
  const rootOf = (node: Expression): Expression => {
    const target = unwrapped(node);
    if (ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target)) {
      return rootOf(target.expression);
    }
    return target;
  };

  const symbolOf = (node: Expression): Symbol | undefined => {
    const root = rootOf(node);
    return ts.isIdentifier(root) ? canonical(checker.getSymbolAtLocation(root)) : undefined;
  };

  /**
   * The first write into any of `targets` inside `subtree`: a member assignment,
   * a `delete`, an `++`/`--`, or a mutator call whose target is a member of a
   * target. With `filter`, a write whose key is statically known and safe does
   * not count.
   */
  const writeInto = (targets: Set<Symbol>, subtree: Node, filter: MutationFilter | undefined): Node | undefined => {
    let found: Node | undefined;
    /** The expression roots at one of the targets, member or not: `o` in `defineProperty(o, …)`. */
    const rootsAt = (node: Expression): boolean => {
      const owner = symbolOf(node);
      return owner !== undefined && targets.has(owner);
    };
    /** A write target must be a member: `attrs[key] = v`, never a bare binding. */
    const hits = (node: Expression): boolean => {
      const target = unwrapped(node);
      if (!ts.isPropertyAccessExpression(target) && !ts.isElementAccessExpression(target)) return false;
      return rootsAt(target);
    };
    const keyIsSafe = (node: Expression): boolean => {
      if (!filter?.keyIsSafe) return false;
      return filter.keyIsSafe(staticMemberKey(node), node);
    };
    const argKeyIsSafe = (call: import('typescript').CallExpression): boolean => {
      if (!filter?.keyIsSafe || !call.arguments[1]) return false;
      return filter.keyIsSafe(staticKeyArg(call.arguments[1]), call);
    };
    const walk = (node: Node): void => {
      if (found) return;
      if (ts.isCallExpression(node) && node.arguments.length) {
        const callee = node.expression.getText();
        if (MUTATORS.has(callee) && rootsAt(node.arguments[0])) {
          // `Object.defineProperty(o, 'title', …)` names its key; a write to a
          // safe key cannot add the policed attribute. The other mutators can
          // carry it (a source object, a prototype) and always count.
          if (KEYED_MUTATORS.has(callee) && argKeyIsSafe(node)) {
            // fall through to the children
          } else {
            found = node;
            return;
          }
        }
      }
      if (ts.isBinaryExpression(node)) {
        const kind = node.operatorToken.kind;
        if (
          kind >= ts.SyntaxKind.FirstAssignment &&
          kind <= ts.SyntaxKind.LastAssignment &&
          hits(node.left) &&
          !keyIsSafe(node.left)
        ) {
          found = node.left;
          return;
        }
      }
      if (ts.isDeleteExpression(node) && hits(node.expression) && !keyIsSafe(node.expression)) {
        found = node.expression;
        return;
      }
      if (
        (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
        (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken) &&
        hits(node.operand) &&
        !keyIsSafe(node.operand)
      ) {
        found = node.operand;
        return;
      }
      ts.forEachChild(node, walk);
    };
    walk(subtree);
    return found;
  };

  /** Every identifier a parameter binds, destructuring included: `function f({ box })` binds `box`. */
  const paramSymbols = (parameter: import('typescript').ParameterDeclaration): Symbol[] => {
    const out: Symbol[] = [];
    const walk = (name: import('typescript').BindingName): void => {
      if (ts.isIdentifier(name)) {
        const symbol = canonical(checker.getSymbolAtLocation(name));
        if (symbol) out.push(symbol);
        return;
      }
      for (const element of name.elements) {
        if (ts.isBindingElement(element)) walk(element.name);
      }
    };
    walk(parameter.name);
    return out;
  };

  /**
   * The parameters each local function writes into, so a call that passes the
   * stamped object to it counts as a write: `function install(o) {
   * Object.defineProperty(o, 'id', { get }) } install(row)`. An arrow assigned to
   * a const (`const install = (o) => { … }`) is the same function, a write
   * through an alias of the parameter (`const c = b; c.x = …`) is the same
   * write, and a destructured parameter (`function f({ box }) { box.attrs = … }`)
   * writes into the object passed at that position. A parameter passed on to
   * another mutating function mutates too, so this is a fixpoint. The filter
   * decides which writes count, exactly as for direct writes.
   */
  const mutatingParams = (
    file: import('typescript').SourceFile,
    filter: MutationFilter | undefined,
  ): Map<Symbol, Set<number>> => {
    let byFile = mutatingParamsByFilter.get(filter);
    if (!byFile) mutatingParamsByFilter.set(filter, (byFile = new Map()));
    const cached = byFile.get(file);
    if (cached) return cached;
    const functions = new Map<Symbol, { params: Symbol[]; paramDecls: Node[]; body: Node | undefined }>();
    const collect = (node: Node): void => {
      if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node)) {
        // Named function, or a function expression / arrow assigned to a const.
        const named = node.name && ts.isIdentifier(node.name) ? node.name : undefined;
        const variable =
          !named && ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name) ? node.parent.name : undefined;
        const nameIdentifier = named ?? variable;
        const symbol = nameIdentifier ? canonical(checker.getSymbolAtLocation(nameIdentifier)) : undefined;
        if (symbol) {
          functions.set(symbol, {
            params: node.parameters.flatMap(paramSymbols),
            paramDecls: [...node.parameters],
            body: node.body,
          });
        }
      }
      ts.forEachChild(node, collect);
    };
    collect(file);
    const mutated = new Map<Symbol, Set<number>>();
    for (const [fn, info] of functions) {
      const indexes = new Set<number>();
      info.params.forEach((param, index) => {
        const decl = info.paramDecls[index];
        const targets = decl ? aliasesOf(param, decl) : new Set<Symbol>([param]);
        if (info.body && writeInto(targets, info.body, filter)) indexes.add(index);
      });
      if (indexes.size) mutated.set(fn, indexes);
    }
    // Pass-through: F hands its parameter to G at an index G mutates.
    let changed = true;
    while (changed) {
      changed = false;
      for (const [fn, info] of functions) {
        if (!info.body) continue;
        const indexes = mutated.get(fn) ?? new Set<number>();
        const passThrough = (node: Node): void => {
          if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
            const callee = canonical(checker.getSymbolAtLocation(node.expression));
            const calleeMutated = callee ? mutated.get(callee) : undefined;
            if (calleeMutated) {
              info.params.forEach((param, index) => {
                for (const mutatedIndex of calleeMutated) {
                  const arg = node.arguments[mutatedIndex];
                  if (arg && symbolOf(arg) === param && !indexes.has(index)) {
                    indexes.add(index);
                    changed = true;
                  }
                }
              });
            }
          }
          ts.forEachChild(node, passThrough);
        };
        passThrough(info.body);
        if (indexes.size) mutated.set(fn, indexes);
      }
    }
    byFile.set(file, mutated);
    return mutated;
  };

  const mutationOf = (
    symbol: Symbol,
    declaration: Node,
    filter?: MutationFilter,
  ): Node | undefined => {
    const cache = mutatedCache(filter);
    const cached = cache.get(symbol);
    if (cached !== undefined || cache.has(symbol)) return cached;
    const aliases = aliasesOf(symbol, declaration);
    const file = declaration.getSourceFile();
    const functions = mutatingParams(file, filter);
    const rootsAt = (node: Expression): boolean => {
      const owner = symbolOf(node);
      return owner !== undefined && aliases.has(owner);
    };
    const hits = (node: Expression): boolean => {
      const target = unwrapped(node);
      if (!ts.isPropertyAccessExpression(target) && !ts.isElementAccessExpression(target)) return false;
      return rootsAt(target);
    };
    const keyIsSafe = (node: Expression): boolean => {
      if (!filter?.keyIsSafe) return false;
      return filter.keyIsSafe(staticMemberKey(node), node);
    };
    const argKeyIsSafe = (call: import('typescript').CallExpression): boolean => {
      if (!filter?.keyIsSafe || !call.arguments[1]) return false;
      return filter.keyIsSafe(staticKeyArg(call.arguments[1]), call);
    };
    let found: Node | undefined;
    const walk = (node: Node): void => {
      if (found) return;
      if (ts.isCallExpression(node) && node.arguments.length && rootsAt(node.arguments[0])) {
        const callee = node.expression.getText();
        if (MUTATORS.has(callee)) {
          // A keyed mutator naming a safe key cannot add the policed attribute;
          // the other mutators can carry it and always count.
          if (!(KEYED_MUTATORS.has(callee) && argKeyIsSafe(node))) {
            found = node;
            return;
          }
        }
      }
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
        // A local function the object is passed to, at an index it writes into:
        // `install(row)` runs `Object.defineProperty(o, …)` on row's object.
        // A destructured parameter is fed by an object literal (`install({ box })`),
        // so the argument's properties are checked for the target too.
        const callee = canonical(checker.getSymbolAtLocation(node.expression));
        const indexes = callee ? functions.get(callee) : undefined;
        if (indexes) {
          for (const index of indexes) {
            const arg = node.arguments[index];
            if (!arg) continue;
            if (rootsAt(arg)) {
              found = node;
              return;
            }
            const argNode = unwrapped(arg);
            if (ts.isObjectLiteralExpression(argNode)) {
              const carries = argNode.properties.some((property) => {
                if (ts.isShorthandPropertyAssignment(property)) {
                  const valueSymbol = checker.getShorthandAssignmentValueSymbol(property);
                  return valueSymbol !== undefined && aliases.has(canonical(valueSymbol) ?? valueSymbol);
                }
                return ts.isPropertyAssignment(property) && rootsAt(property.initializer);
              });
              if (carries) {
                found = node;
                return;
              }
            }
          }
        }
      }
      if (ts.isBinaryExpression(node)) {
        const kind = node.operatorToken.kind;
        if (
          kind >= ts.SyntaxKind.FirstAssignment &&
          kind <= ts.SyntaxKind.LastAssignment &&
          hits(node.left) &&
          !keyIsSafe(node.left)
        ) {
          found = node.left;
          return;
        }
      }
      if (ts.isDeleteExpression(node) && hits(node.expression) && !keyIsSafe(node.expression)) {
        found = node.expression;
        return;
      }
      if (
        (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
        (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken) &&
        hits(node.operand) &&
        !keyIsSafe(node.operand)
      ) {
        found = node.operand;
        return;
      }
      ts.forEachChild(node, walk);
    };
    walk(file);
    cache.set(symbol, found);
    return found;
  };

  return { mutationOf };
};

export const makePurityProver = (context: PurityContext) => {
  const { ts, checker, unwrapped, resolveHelper, canonical, isGeneratedRegistryRoot } = context;
  const isRegistryChain = context.isRegistryChain ?? (() => false);

  const sourceText = (node: Node): string => {
    const raw = node.getText();
    return raw.length > MAX_TEXT ? `${raw.slice(0, MAX_TEXT - 3)}...` : raw;
  };

  const reject = (node: Node, reason: string): PurityVerdict => ({ ok: false, node, reason });

  /**
   * Binary operators that convert an operand to a primitive: `+` runs
   * `ToPrimitive`, the arithmetic and relational ones run `ToNumber`. `===`,
   * `&&`, `||` and `??` run no user code on the operand, so they are not listed.
   * `in` and `instanceof` are handled separately below: both can run user code
   * without converting anything (`Proxy`'s `has` trap, `Symbol.hasInstance`).
   */
  const coercesOperands = (kind: import('typescript').SyntaxKind): boolean => {
    switch (kind) {
      case ts.SyntaxKind.PlusToken:
      case ts.SyntaxKind.MinusToken:
      case ts.SyntaxKind.AsteriskToken:
      case ts.SyntaxKind.AsteriskAsteriskToken:
      case ts.SyntaxKind.SlashToken:
      case ts.SyntaxKind.PercentToken:
      case ts.SyntaxKind.LessThanToken:
      case ts.SyntaxKind.LessThanEqualsToken:
      case ts.SyntaxKind.GreaterThanToken:
      case ts.SyntaxKind.GreaterThanEqualsToken:
      case ts.SyntaxKind.EqualsEqualsToken:
      case ts.SyntaxKind.ExclamationEqualsToken:
      case ts.SyntaxKind.AmpersandToken:
      case ts.SyntaxKind.BarToken:
      case ts.SyntaxKind.CaretToken:
      case ts.SyntaxKind.LessThanLessThanToken:
      case ts.SyntaxKind.GreaterThanGreaterThanToken:
      case ts.SyntaxKind.GreaterThanGreaterThanGreaterThanToken:
        return true;
      default:
        return false;
    }
  };

  /**
   * True when the value can only become a primitive through the language's own
   * conversion: a primitive, or a union of primitives. An object - a class
   * instance or an array - may define `toString` or `valueOf`, which a template,
   * `+` or a unary `+` would run and the removal would delete with it.
   *
   * `any` and `unknown` are NOT primitives: they hide a value of any shape, and
   * `retryId(\`${key}\`)` with `key: unknown` ran the object's own `toString` in
   * the E2E lane only.
   */
  const convertsToPrimitiveOnly = (expression: Expression, depth = 0): boolean => {
    if (depth > 4) return false;
    const node = unwrapped(expression);
    const primitive = (type: import('typescript').Type): boolean => {
      const flags = type.flags;
      if (
        flags &
        (ts.TypeFlags.StringLike |
          ts.TypeFlags.NumberLike |
          ts.TypeFlags.BooleanLike |
          ts.TypeFlags.BigIntLike |
          ts.TypeFlags.EnumLike |
          ts.TypeFlags.Null |
          ts.TypeFlags.Undefined |
          ts.TypeFlags.Void |
          ts.TypeFlags.Never)
      ) {
        return true;
      }
      if (type.isUnion()) return type.types.every(primitive);
      if (type.isIntersection()) return type.types.every(primitive);
      return false;
    };
    if (primitive(checker.getTypeAtLocation(node))) return true;
    // Plain data converts with the language's own rules: no user `toString`.
    return isPlainData(node, depth + 1);
  };

  /** The statically known name of a property, or undefined when it is computed. */
  const memberName = (name: import('typescript').PropertyName): string | undefined => {
    if (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNoSubstitutionTemplateLiteral(name)) {
      return name.text;
    }
    return undefined;
  };

  /** The object literals a value can hold, and whether the value can change under us. */
  interface Reached {
    readonly literals: readonly import('typescript').ObjectLiteralExpression[];
    /** Local class declarations a `new` produced, so instance members can be inspected. */
    readonly classes?: readonly import('typescript').ClassDeclaration[];
    /** The binding may hold something else at stamp time, so no literal clears it. */
    readonly reassignable: boolean;
  }

  const NONE: Reached = { literals: [], reassignable: false };
  const propValues = context.propValues ?? (() => []);

  const mutationTracker = createMutationTracker({ ts, checker, canonical, unwrapped });
  const isMutated = (symbol: Symbol, declaration: import('typescript').VariableDeclaration): boolean =>
    mutationTracker.mutationOf(symbol, declaration) !== undefined;

  /**
   * The object literals that can flow into a read.
   *
   * A structural type describes the shape of a value, not how it is produced:
   * `const row: { id: string } = { get id() { mark() } }`, the same object returned
   * by a local `getRow()`, and the same object passed to a child as a prop all
   * read like a plain field and all run `mark()`. So the analysis follows the
   * value, not its type: const chains, returns of local functions, and the
   * arguments of every JSX call site for a prop. A value it cannot follow (an
   * import, an API result, a callback parameter) yields nothing here and stays a
   * data read.
   */
  const objectValues = (expression: Expression, depth = 0): Reached => {
    if (depth > 6) return NONE;
    const node = unwrapped(expression);
    if (ts.isObjectLiteralExpression(node)) return { literals: [node], reassignable: false };
    if (ts.isNewExpression(node)) {
      // A constructed value can run code on every read: `new Proxy(target,
      // handler)` runs the handler's `get` trap for `proxy.id`, and the checker
      // sees only the target's type, so no literal can clear the read. A LOCAL
      // class is different: its instance members are right there, and a plain
      // field (`readonly key = 'w1'`) reads as data - only an accessor runs.
      const callee = unwrapped(node.expression);
      const calleeSymbol = ts.isIdentifier(callee) ? canonical(checker.getSymbolAtLocation(callee)) : undefined;
      const classDecl = calleeSymbol?.valueDeclaration;
      if (classDecl && ts.isClassDeclaration(classDecl)) {
        return { literals: [], classes: [classDecl], reassignable: false };
      }
      return { literals: [], reassignable: true };
    }

    const union = (values: readonly Reached[]): Reached => ({
      literals: values.flatMap((value) => value.literals),
      classes: values.flatMap((value) => value.classes ?? []),
      reassignable: values.some((value) => value.reassignable),
    });

    if (ts.isConditionalExpression(node)) {
      return union([objectValues(node.whenTrue, depth + 1), objectValues(node.whenFalse, depth + 1)]);
    }

    if (ts.isIdentifier(node)) {
      const symbol = readSymbol(ts, checker, canonical, node);
      const declaration = symbol?.valueDeclaration;
      if (!declaration) return NONE;
      if (ts.isVariableDeclaration(declaration)) {
        if (!declaration.initializer) return NONE;
        // Only a const can be assumed to still hold this value at stamp time, and
        // only while nothing in the program rewrites the object itself.
        if ((ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const) === 0) {
          return { literals: [], reassignable: true };
        }
        if (isMutated(symbol, declaration)) return { literals: [], reassignable: true };
        return objectValues(declaration.initializer, depth + 1);
      }
      // A prop: the parent decides what the read sees.
      if (ts.isParameter(declaration) || ts.isBindingElement(declaration)) {
        return union(propValues(node, undefined).map((value) => objectValues(value, depth + 1)));
      }
      return NONE;
    }

    if (ts.isPropertyAccessExpression(node) && !node.questionDotToken) {
      const wanted = memberName(node.name);
      const base = objectValues(node.expression, depth + 1);
      if (base.reassignable) return base;
      const fromLiterals: Reached[] = [];
      for (const literal of base.literals) {
        for (const property of literal.properties) {
          // `const holder = { row }`: the shorthand's value is the binding `row`
          // names, so `holder.row` reaches row's object and its accessors.
          if (ts.isShorthandPropertyAssignment(property)) {
            if (wanted === undefined || property.name.text !== wanted) continue;
            const valueSymbol = checker.getShorthandAssignmentValueSymbol(property);
            const valueDecl = valueSymbol?.valueDeclaration;
            if (valueDecl && ts.isVariableDeclaration(valueDecl) && valueDecl.initializer) {
              fromLiterals.push(objectValues(valueDecl.initializer, depth + 1));
            }
            continue;
          }
          if (!ts.isPropertyAssignment(property)) continue;
          if (wanted === undefined || memberName(property.name) !== wanted) continue;
          fromLiterals.push(objectValues(property.initializer, depth + 1));
        }
      }
      if (fromLiterals.length) return union(fromLiterals);
      // `props.row.id`: the parent passes `row` to the component.
      const owner = unwrapped(node.expression);
      if (ts.isIdentifier(owner)) {
        const passed = propValues(owner, wanted);
        if (passed.length) return union(passed.map((value) => objectValues(value, depth + 1)));
      }
      return NONE;
    }

    if (ts.isCallExpression(node) && !node.questionDotToken) {
      // `Proxy.revocable(target, handler).proxy` reads through the handler's
      // get trap on every member read; the checker sees only the target's type.
      if (node.expression.getText().startsWith('Proxy.')) return { literals: [], reassignable: true };
      // A local helper that builds the value: `getRow()` returns the literal.
      const declaration = canonical(checker.getSymbolAtLocation(node.expression))?.valueDeclaration;
      const body =
        declaration && ts.isFunctionDeclaration(declaration)
          ? declaration
          : declaration && ts.isVariableDeclaration(declaration) && declaration.initializer
            ? unwrapped(declaration.initializer)
            : undefined;
      if (!body) return NONE;
      const returned = returnedExpressions(ts, body);
      if (!returned.length) return NONE;
      return union(returned.map((value) => objectValues(value, depth + 1)));
    }

    return NONE;
  };

  /**
   * The statically known key of an element access: a literal, or a const bound
   * to a literal (`const key = 'id'; row[key]` reads the same member as
   * `row.id`). Anything else is a computed index.
   */
  const staticAccessKey = (expression: Expression | undefined): string | undefined => {
    if (!expression) return undefined;
    const value = unwrapped(expression);
    if (ts.isStringLiteralLike(value) || ts.isNoSubstitutionTemplateLiteral(value) || ts.isNumericLiteral(value)) {
      return value.text;
    }
    if (ts.isIdentifier(value)) {
      const declaration = canonical(checker.getSymbolAtLocation(value))?.valueDeclaration;
      if (
        declaration &&
        ts.isVariableDeclaration(declaration) &&
        declaration.initializer &&
        (ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const) !== 0
      ) {
        return staticAccessKey(declaration.initializer);
      }
    }
    return undefined;
  };

  /**
   * True when reading `name` off `base` reaches a getter, a spread or a computed
   * key **in this program**. A structural type hides the implementation: `const
   * row: { id: string } = { get id() { mark() } }` reads like a plain field, so
   * the type alone cannot clear the read - the concrete object has to be
   * inspected, wherever it was built. A value that arrives from elsewhere (an
   * import, an API result) is not constructed here and stays a data read.
   */
  const hasHiddenAccessor = (base: Expression, name: string | undefined, depth = 0): boolean => {
    const reach = objectValues(base, depth);
    // A binding that may have been reassigned cannot be cleared by the literal
    // it was initialised with.
    if (reach.reassignable) return true;
    const wanted = name;
    for (const literal of reach.literals) {
      for (const property of literal.properties) {
        // Anything can arrive through a spread, and a computed key can be anything.
        if (ts.isSpreadAssignment(property) || ts.isComputedPropertyName(property.name)) return true;
        if (wanted !== undefined && memberName(property.name) !== wanted) continue;
        if (ts.isGetAccessorDeclaration(property)) return true;
        if (ts.isPropertyAssignment(property)) break;
      }
    }
    // Instance members of a local class a `new` produced: a plain field reads
    // as data, an accessor runs - a base class may hide one, and a computed
    // member name could be the accessor under any name.
    for (const cls of reach.classes ?? []) {
      if ((cls.heritageClauses ?? []).length > 0) return true;
      for (const member of cls.members) {
        const nameNode = (member as { name?: import('typescript').PropertyName }).name;
        if (!nameNode) continue;
        const memberKey = memberName(nameNode);
        if (memberKey === undefined) return true;
        if (wanted !== undefined && memberKey !== wanted) continue;
        const isStatic =
          ts.canHaveModifiers(member) &&
          (ts.getModifiers(member) ?? []).some((modifier) => modifier.kind === ts.SyntaxKind.StaticKeyword);
        if (isStatic) continue;
        if (ts.isGetAccessorDeclaration(member)) return true;
      }
    }
    return false;
  };


  /**
   * A value whose property reads cannot run user code: literals, arrays and
   * objects built only from property assignments of plain data, and consts bound
   * to such a value. A getter, method, computed key or spread makes it unknown.
   */
  const isPlainData = (expression: Expression, depth = 0): boolean => {
    if (depth > 6) return false;
    const node = unwrapped(expression);
    if (ts.isStringLiteralLike(node) || ts.isNumericLiteral(node) || ts.isRegularExpressionLiteral(node)) return true;
    if (
      node.kind === ts.SyntaxKind.TrueKeyword ||
      node.kind === ts.SyntaxKind.FalseKeyword ||
      node.kind === ts.SyntaxKind.NullKeyword
    ) {
      return true;
    }
    if (ts.isNoSubstitutionTemplateLiteral(node)) return true;
    if (ts.isTemplateExpression(node)) return node.templateSpans.every((span) => isPlainData(span.expression, depth + 1));
    if (ts.isObjectLiteralExpression(node)) {
      return node.properties.every((property) => {
        if (!ts.isPropertyAssignment(property)) return false;
        if (ts.isComputedPropertyName(property.name)) return false;
        return isPlainData(property.initializer, depth + 1);
      });
    }
    if (ts.isArrayLiteralExpression(node)) {
      return node.elements.every((element) => !ts.isSpreadElement(element) && isPlainData(element, depth + 1));
    }
    if (ts.isIdentifier(node)) {
      const symbol = readSymbol(ts, checker, canonical, node);
      const declaration = symbol?.valueDeclaration;
      if (declaration && ts.isVariableDeclaration(declaration) && declaration.initializer) {
        // Only a const can be assumed to still hold this value at stamp time,
        // and only while nothing in the program rewrites the object itself:
        // `value.valueOf = ...` after the literal leaves it looking plain while
        // the conversion runs user code.
        if ((ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const) === 0) return false;
        if (isMutated(symbol, declaration)) return false;
        return isPlainData(declaration.initializer, depth + 1);
      }
      return false;
    }
    return false;
  };

  /** True when the callee is a pure builder call chain: `f(...)(...)`, or a declared factory. */
  const isKnownFactoryCall = (call: CallExpression): boolean => {
    const callee = unwrapped(call.expression);
    if (ts.isCallExpression(callee)) return isKnownFactoryCall(callee);
    const helper = resolveHelper(callee);
    if (helper && PURE_HELPERS.has(helper)) return true;
    if (ts.isIdentifier(callee)) {
      const declaration = canonical(checker.getSymbolAtLocation(callee))?.valueDeclaration;
      if (declaration && ts.isVariableDeclaration(declaration) && declaration.initializer) {
        const initializer = unwrapped(declaration.initializer);
        if (ts.isCallExpression(initializer)) {
          const initializerHelper = resolveHelper(initializer.expression);
          if (initializerHelper && PURE_HELPERS.has(initializerHelper)) return true;
        }
      }
    }
    if (isRegistryChain(callee)) return true;
    return isGeneratedRegistryRoot(callee);
  };

  const prove = (expression: Expression, depth = 0): PurityVerdict => {
    if (depth > MAX_DEPTH) return reject(expression, 'the expression is nested too deeply to prove');
    const node = unwrapped(expression);

    if (ts.isStringLiteralLike(node) || ts.isNumericLiteral(node) || ts.isRegularExpressionLiteral(node)) {
      return { ok: true };
    }
    if (
      node.kind === ts.SyntaxKind.TrueKeyword ||
      node.kind === ts.SyntaxKind.FalseKeyword ||
      node.kind === ts.SyntaxKind.NullKeyword
    ) {
      return { ok: true };
    }
    // Reading a binding has no side effects; only *how* it is read can.
    if (ts.isIdentifier(node)) return { ok: true };
    if (ts.isNoSubstitutionTemplateLiteral(node)) return { ok: true };
    if (ts.isTemplateExpression(node)) {
      for (const span of node.templateSpans) {
        // A substitution is a `ToString` of the value: an object's own
        // `toString` runs inside the stamp and disappears with it.
        if (!convertsToPrimitiveOnly(span.expression)) {
          return reject(
            span.expression,
            `"${sourceText(span.expression)}" is converted to a string inside the stamp and may run its own toString(); pass a plain value instead`,
          );
        }
        const verdict = prove(span.expression, depth + 1);
        if (!verdict.ok) return verdict;
      }
      return { ok: true };
    }
    if (ts.isPropertyAccessExpression(node)) {
      if (node.questionDotToken) {
        return reject(node, `"${sourceText(node)}" is an optional read that may be skipped; pass a plain value instead`);
      }
      // The base is proven first: a computed key inside an object literal is its
      // own finding, and saying "getter" about it would name the wrong cause.
      const baseVerdict = prove(node.expression, depth + 1);
      if (!baseVerdict.ok) return baseVerdict;
      // A data field read is not an effect; only a real accessor can run code.
      const property = checker.getSymbolAtLocation(node.name);
      const accessor = (property?.declarations ?? []).some((decl) => ts.isGetAccessorDeclaration(decl));
      if (accessor || hasHiddenAccessor(node.expression, memberName(node.name))) {
        return reject(
          node,
          `"${sourceText(node)}" reads a getter that can run code; a strict build removes the stamp and the read with it - keep the value in code that survives (a rendered value, a prop, state) or pass a plain value`,
        );
      }
      return prove(node.expression, depth + 1);
    }
    if (ts.isElementAccessExpression(node)) {
      if (!isPlainData(unwrapped(node.expression))) {
        return reject(node, `"${sourceText(node)}" indexes a value that may run a getter`);
      }
      const index = node.argumentExpression;
      // `row[key]` with a statically known key reads the same member as
      // `row.id`: the getter check has to run for it too, or switching the read
      // to an element access would lose the accessor.
      const keyName = staticAccessKey(index);
      if (keyName === undefined || !isPlainData(unwrapped(index!))) {
        return reject(node, `"${sourceText(node)}" uses a computed index; pass a plain value instead`);
      }
      if (hasHiddenAccessor(node.expression, keyName)) {
        return reject(
          node,
          `"${sourceText(node)}" reads a getter that can run code; a strict build removes the stamp and the read with it - keep the value in code that survives (a rendered value, a prop, state) or pass a plain value`,
        );
      }
      return { ok: true };
    }
    if (ts.isCallExpression(node)) {
      if (node.questionDotToken) return reject(node, `"${sourceText(node)}" is an optional call that may be skipped`);
      if (!isKnownFactoryCall(node)) {
        return reject(
          node,
          `"${sourceText(node)}" calls code that cannot be proven free of side effects; compute it into a const before the element`,
        );
      }
      // `factory(x)('k')` is one deletable expression, but each link has its own
      // arguments: `factory(label += ' After')('x')` used to pass because only the
      // outermost call was inspected, and the write vanished with the stamp.
      const links: CallExpression[] = [node];
      let callee = unwrapped(node.expression);
      while (ts.isCallExpression(callee)) {
        links.push(callee);
        callee = unwrapped(callee.expression);
      }
      for (const link of links) {
        for (const argument of link.arguments) {
          if (ts.isSpreadElement(argument)) {
            return reject(argument, `a spread argument in "${sourceText(link)}" cannot be proven`);
          }
          const verdict = prove(argument, depth + 1);
          if (!verdict.ok) return verdict;
        }
      }
      return { ok: true };
    }
    if (ts.isBinaryExpression(node)) {
      if (node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
        return reject(
          node,
          `"${sourceText(node)}" assigns inside the stamp and would disappear with it; move it before the element`,
        );
      }
      // `in` calls [[HasProperty]] on the right operand: a Proxy runs its has
      // trap, which is user code removed with the stamp. The left operand is
      // converted to a property key, so an object's own toString() runs too.
      if (node.operatorToken.kind === ts.SyntaxKind.InKeyword) {
        if (!isPlainData(unwrapped(node.right))) {
          return reject(
            node.right,
            `"${sourceText(node)}" applies \`in\` to a value that may be a Proxy, whose has trap runs user code inside the stamp; move it before the element`,
          );
        }
        if (!convertsToPrimitiveOnly(node.left)) {
          return reject(
            node.left,
            `"${sourceText(node)}" converts the left operand of \`in\` to a property key and may run its own toString(); pass a plain value instead`,
          );
        }
      }
      // `instanceof` reads Symbol.hasInstance off the right operand and may call
      // it, and walks the left operand's prototype chain, where a Proxy's
      // getPrototypeOf trap runs. Only a local class without a custom
      // Symbol.hasInstance (and without a base class that could hold one) and a
      // plain-data left operand are provably free of both.
      if (node.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword) {
        const right = unwrapped(node.right);
        const rightSymbol = ts.isIdentifier(right) ? canonical(checker.getSymbolAtLocation(right)) : undefined;
        const rightClass = rightSymbol?.valueDeclaration;
        const localClass = rightClass && ts.isClassDeclaration(rightClass) ? rightClass : undefined;
        /**
         * The key a computed member name evaluates to when it is a `Symbol` read:
         * `[Symbol.hasInstance]` and `[Symbol['hasInstance']]` are the same key.
         * A computed name that cannot be resolved could still be that key, so it
         * counts too - only a resolvable key that is NOT hasInstance is cleared.
         */
        const symbolKeyOf = (expr: Expression): string | undefined | 'unknown' => {
          const key = unwrapped(expr);
          if (ts.isPropertyAccessExpression(key) && key.expression.getText() === 'Symbol') return key.name.text;
          if (ts.isElementAccessExpression(key) && key.expression.getText() === 'Symbol') {
            return staticAccessKey(key.argumentExpression) ?? 'unknown';
          }
          return 'unknown';
        };
        const customHasInstance =
          localClass?.members.some((member) => {
            const name = (member as { name?: import('typescript').PropertyName }).name;
            if (!name || !ts.isComputedPropertyName(name)) return false;
            const key = symbolKeyOf(name.expression);
            return key === 'unknown' || key === 'hasInstance';
          }) ?? false;
        const hasHeritage = (localClass?.heritageClauses ?? []).length > 0;
        // A write after the class declaration (`C[Symbol.hasInstance] = fn`,
        // `Object.defineProperty(C, Symbol.hasInstance, …)`) installs the hook
        // just as well; only a statically named, non-hasInstance key is safe.
        const classRewritten =
          localClass && rightSymbol
            ? mutationTracker.mutationOf(rightSymbol, localClass, {
                keyIsSafe: (key) => key !== undefined && key !== 'hasInstance',
              }) !== undefined
            : false;
        if (!localClass || customHasInstance || hasHeritage || classRewritten) {
          return reject(
            node.right,
            `"${sourceText(node)}" applies \`instanceof\` to a right operand whose Symbol.hasInstance may be user code; move it before the element`,
          );
        }
        if (!isPlainData(unwrapped(node.left))) {
          return reject(
            node.left,
            `"${sourceText(node)}" walks the prototype chain of the left operand, which may be a Proxy; move it before the element`,
          );
        }
      }
      // `obj + ''` and `count * 2` are implicit conversions: the value's own
      // `toString`/`valueOf` runs inside the stamp and leaves with it. A primitive
      // or plain data converts with the language's rules and nothing else to run.
      if (coercesOperands(node.operatorToken.kind)) {
        for (const side of [node.left, node.right]) {
          if (!convertsToPrimitiveOnly(side)) {
            return reject(
              side,
              `"${sourceText(node)}" converts "${sourceText(side)}" to a primitive inside the stamp and may run its own valueOf() or toString(); pass a plain value instead`,
            );
          }
        }
      }
      const left = prove(node.left, depth + 1);
      if (!left.ok) return left;
      return prove(node.right, depth + 1);
    }
    if (ts.isPrefixUnaryExpression(node)) {
      if (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken) {
        return reject(node, `"${sourceText(node)}" changes state inside the stamp; move it before the element`);
      }
      // `+value`, `-value` and `~value` convert the operand: `retryId(+value)`
      // ran the value's own `valueOf()` in the E2E lane and printed Before in
      // production. `!`, `typeof` and `void` convert nothing and stay allowed.
      if (node.operator === ts.SyntaxKind.PlusToken || node.operator === ts.SyntaxKind.MinusToken || node.operator === ts.SyntaxKind.TildeToken) {
        if (!convertsToPrimitiveOnly(node.operand)) {
          return reject(
            node.operand,
            `"${sourceText(node)}" converts "${sourceText(node.operand)}" to a primitive inside the stamp and may run its own valueOf(); pass a plain value instead`,
          );
        }
      }
      return prove(node.operand, depth + 1);
    }
    if (ts.isPostfixUnaryExpression(node)) {
      return reject(node, `"${sourceText(node)}" changes state inside the stamp; move it before the element`);
    }
    if (ts.isDeleteExpression(node)) {
      return reject(node, `"${sourceText(node)}" deletes state inside the stamp; move it before the element`);
    }
    if (ts.isNewExpression(node)) {
      return reject(node, `"${sourceText(node)}" constructs an object; compute it into a const before the element`);
    }
    if (ts.isAwaitExpression(node) || ts.isYieldExpression(node)) {
      return reject(node, `"${sourceText(node)}" suspends the component; compute it before the element`);
    }
    if (ts.isTaggedTemplateExpression(node)) {
      return reject(node, `"${sourceText(node)}" runs a tag function; compute it into a const before the element`);
    }
    if (ts.isConditionalExpression(node)) {
      return reject(node, `"${sourceText(node)}" is conditional; compute it into a const before the element`);
    }
    // A literal is deletable when every member is: `{ hero: sid('x') }` is a
    // registry of pure builders, not an opaque value.
    if (ts.isObjectLiteralExpression(node)) {
      for (const property of node.properties) {
        if (!ts.isPropertyAssignment(property)) {
          return reject(property, `"${property.getText()}" cannot be proven (only plain property assignments are)`);
        }
        // The key expression is evaluated when the literal is built, so a write
        // inside it (`{ [label += ' x']: 0 }`) would leave with the stamp.
        if (ts.isComputedPropertyName(property.name)) {
          return reject(
            property.name,
            `"${property.name.getText()}" computes a key inside the stamp and would disappear with it; compute it into a const before the element`,
          );
        }
        const verdict = prove(property.initializer, depth + 1);
        if (!verdict.ok) return verdict;
      }
      return { ok: true };
    }
    if (ts.isArrayLiteralExpression(node)) {
      for (const element of node.elements) {
        if (ts.isSpreadElement(element)) return reject(element, 'a spread element cannot be proven');
        const verdict = prove(element, depth + 1);
        if (!verdict.ok) return verdict;
      }
      return { ok: true };
    }
    return reject(node, `"${sourceText(node)}" cannot be proven free of side effects`);
  };

  return (expression: Expression): PurityVerdict => prove(expression);
};
