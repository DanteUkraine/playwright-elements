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
export const MUTATOR_CALLS: ReadonlySet<string> = new Set([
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
   * object outright and is never safe). `chain` is the write's member chain
   * RELATIVE to the matched target object: a write through `holder.attrs[key]`
   * where `holder = { attrs }` matched `attrs` at the `holder.attrs` link, so
   * the chain is `[undefined]` (the runtime key), not `['attrs', undefined]`.
   */
  readonly keyIsSafe?: (key: string | undefined, write: Node, chain: readonly (string | undefined)[]) => boolean;
}

/** What a function does to the arguments passed at its parameter positions. */
export interface MutatingParamEntry {
  /** Parameter positions written into. */
  readonly indexes: ReadonlySet<number>;
  /** Parameter positions that are rest parameters (`...items`). */
  readonly rest: ReadonlySet<number>;
  /**
   * Per rest-parameter position, the call ARGUMENT indexes a write can hit:
   * `items[1][key] = v` writes into the argument passed at `position + 1`, so
   * the static element index selects the argument, not a member of the array.
   * `any` stays true for a write through a runtime index, which can hit every
   * argument from the position on.
   */
  readonly restArgs: ReadonlyMap<number, { readonly args: ReadonlySet<number>; readonly any: boolean }>;
}

/**
 * The argument indexes of a call that a mutating parameter position can hit:
 * the parameter's own index, or — for a rest parameter — the mapped element
 * indexes (`position + staticIndex`), or every argument from the position on
 * when the index is not statically known.
 */
export const callArgIndexes = (
  entry: MutatingParamEntry,
  paramIndex: number,
  argCount: number,
): readonly number[] => {
  const from = (start: number): number[] => {
    const out: number[] = [];
    for (let index = start; index < argCount; index++) out.push(index);
    return out;
  };
  const restInfo = entry.restArgs.get(paramIndex);
  if (restInfo) {
    if (restInfo.any) return from(paramIndex);
    return [...restInfo.args].filter((index) => index < argCount);
  }
  if (entry.rest.has(paramIndex)) return from(paramIndex);
  return paramIndex < argCount ? [paramIndex] : [];
};

/**
 * The statically known key of a key expression: a literal, a const bound to
 * one, or a `Symbol` member read. Shared by the tracker and the callee
 * resolvers below.
 */
const staticKeyOf = (
  ts: Ts,
  checker: import('typescript').TypeChecker,
  canonical: (symbol: Symbol | undefined) => Symbol | undefined,
  unwrapped: (expression: Expression) => Expression,
  node: Expression,
): string | undefined => {
  const key = unwrapped(node);
  if (ts.isStringLiteralLike(key) || ts.isNoSubstitutionTemplateLiteral(key) || ts.isNumericLiteral(key)) {
    return key.text;
  }
  // `Symbol.hasInstance` and `Symbol['hasInstance']` name the same well-known key.
  if (ts.isPropertyAccessExpression(key) && !key.questionDotToken && key.expression.getText() === 'Symbol') {
    return key.name.text;
  }
  if (ts.isElementAccessExpression(key) && key.expression.getText() === 'Symbol' && key.argumentExpression) {
    return staticKeyOf(ts, checker, canonical, unwrapped, key.argumentExpression);
  }
  if (ts.isIdentifier(key)) {
    const declaration = canonical(checker.getSymbolAtLocation(key))?.valueDeclaration;
    if (
      declaration &&
      ts.isVariableDeclaration(declaration) &&
      declaration.initializer &&
      (ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const) !== 0
    ) {
      return staticKeyOf(ts, checker, canonical, unwrapped, declaration.initializer);
    }
  }
  return undefined;
};

/**
 * The function a call invokes, however the callee is spelled: a plain
 * identifier (`decorate(...)`), a namespace member (`helpers.decorate(...)`
 * with `import * as helpers` — the property symbol is an alias, so the
 * canonical resolver lands on the declaration in the other module), or a
 * computed member with a static key (`helpers['decorate'](...)`).
 */
export const makeCalleeResolver = (context: MutationTrackerContext) => {
  const { ts, checker, canonical, unwrapped } = context;
  /**
   * A member of a namespace import (`import * as helpers`): the object's
   * declaration is the NamespaceImport, whose module's export table holds the
   * member under its name — `helpers.decorate` and `helpers['decorate']` both.
   */
  const namespaceMember = (object: Expression, key: string): Symbol | undefined => {
    const obj = unwrapped(object);
    if (!ts.isIdentifier(obj)) return undefined;
    const declaration = checker.getSymbolAtLocation(obj)?.declarations?.[0];
    if (!declaration || !ts.isNamespaceImport(declaration)) return undefined;
    const moduleSpecifier = declaration.parent.parent.moduleSpecifier;
    if (!ts.isStringLiteral(moduleSpecifier)) return undefined;
    const moduleSymbol = checker.getSymbolAtLocation(moduleSpecifier);
    const exported = moduleSymbol?.exports?.get(key as import('typescript').__String);
    return canonical(exported);
  };
  return (expression: Expression): Symbol | undefined => {
    const node = unwrapped(expression);
    if (ts.isIdentifier(node)) return canonical(checker.getSymbolAtLocation(node));
    if (ts.isPropertyAccessExpression(node) && !node.questionDotToken) {
      return canonical(checker.getSymbolAtLocation(node.name)) ?? namespaceMember(node.expression, node.name.text);
    }
    if (ts.isElementAccessExpression(node) && node.argumentExpression) {
      const key = staticKeyOf(ts, checker, canonical, unwrapped, node.argumentExpression);
      if (key === undefined) return undefined;
      return canonical(checker.getSymbolAtLocation(node)) ?? namespaceMember(node.expression, key);
    }
    return undefined;
  };
};

/**
 * The expressions the argument at `index` of a call can be. A spread argument
 * (`f(...args)`) with a statically known tuple (`const args = [a, b] as
 * const`) maps argument indexes onto the tuple's elements; an unknown spread
 * yields `'any'` so the caller keeps the conservative verdict.
 */
export const makeCallArgsResolver = (context: MutationTrackerContext) => {
  const { ts, checker, canonical, unwrapped } = context;
  const tupleElementsOf = (expression: Expression, depth = 0): readonly Expression[] | undefined => {
    if (depth > 4) return undefined;
    const node = unwrapped(expression);
    if (ts.isArrayLiteralExpression(node)) {
      const out: Expression[] = [];
      for (const element of node.elements) {
        if (ts.isSpreadElement(element)) return undefined;
        if (ts.isOmittedExpression(element)) continue;
        out.push(element);
      }
      return out;
    }
    if (ts.isIdentifier(node)) {
      const declaration = canonical(checker.getSymbolAtLocation(node))?.valueDeclaration;
      if (
        declaration &&
        ts.isVariableDeclaration(declaration) &&
        declaration.initializer &&
        (ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const) !== 0
      ) {
        return tupleElementsOf(declaration.initializer, depth + 1);
      }
    }
    return undefined;
  };
  const argumentAt = (call: CallExpression, index: number): readonly Expression[] | 'any' => {
    const args = call.arguments;
    for (let position = 0; position < args.length; position++) {
      const argument = args[position];
      if (ts.isSpreadElement(argument)) {
        if (index < position) return [args[index]];
        const tuple = tupleElementsOf(argument.expression);
        if (tuple) {
          const offset = index - position;
          if (offset < tuple.length) return [tuple[offset]];
          const rest = args.slice(position + 1);
          const restIndex = index - position - tuple.length;
          return restIndex >= 0 && restIndex < rest.length ? [rest[restIndex]] : [];
        }
        return 'any';
      }
    }
    return index < args.length ? [args[index]] : [];
  };
  /**
   * How many arguments the call passes at runtime: a spread of a known tuple
   * contributes its elements, an unknown spread is unbounded (callers pass a
   * large cap and treat an unmapped index conservatively).
   */
  const argCount = (call: CallExpression): number => {
    const args = call.arguments;
    for (let position = 0; position < args.length; position++) {
      const argument = args[position];
      if (ts.isSpreadElement(argument)) {
        const tuple = tupleElementsOf(argument.expression);
        if (!tuple) return Number.MAX_SAFE_INTEGER;
        return position + tuple.length + (args.length - position - 1);
      }
    }
    return args.length;
  };
  return { argumentAt, argCount };
};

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
  /**
   * The parameter positions each local function of `file` writes into, with
   * whether the parameter is a rest parameter. A rest parameter (`...items`)
   * collects every argument from its position on, so a write into `items[1]`
   * can hit the argument passed at index `position + 1` — the element index
   * selects the argument, not a member of the array.
   */
  readonly mutatingParamsOf: (
    file: import('typescript').SourceFile,
    filter?: MutationFilter,
  ) => ReadonlyMap<Symbol, MutatingParamEntry>;
  /**
   * The mutating-parameter entry of a CALLEE symbol, resolved across module
   * boundaries: an imported helper (`import { decorate } from './markers'`)
   * is analysed in the file its declaration lives in, exactly like a local
   * one, so `decorate(attrs, key)` in one module is seen from the call in
   * another.
   */
  readonly mutatingEntryOf: (callee: Symbol | undefined, filter?: MutationFilter) => MutatingParamEntry | undefined;
}

/** Mutators whose second argument is the property key being written. */
/** Mutators whose second argument is the property key being written (exported for the adapter). */
export const KEYED_MUTATOR_CALLS: ReadonlySet<string> = new Set(['Object.defineProperty', 'Reflect.defineProperty', 'Reflect.set']);

/** Tracks writes into a const's object across the whole source file, aliases included. */
export const createMutationTracker = (context: MutationTrackerContext): MutationTracker => {
  const { ts, checker, canonical, unwrapped } = context;
  const calleeResolver = makeCalleeResolver(context);
  const { argumentAt, argCount } = makeCallArgsResolver(context);
  // Cached per filter: the keyed filter decides which writes count, so two
  // callers with different filters must not share a verdict.
  const mutatedByFilter = new Map<MutationFilter | undefined, Map<Symbol, Node | undefined>>();
  const aliasSets = new Map<Symbol, Set<Symbol>>();
  type ParamState = {
    byFile: Map<import('typescript').SourceFile, Map<Symbol, MutableEntry>>;
    /** Files whose fixpoint is on the stack; a re-entrant read sees a partial map. */
    computing: Set<import('typescript').SourceFile>;
    /** Files whose cached map may rest on a partial read (an import cycle). */
    dirty: Set<import('typescript').SourceFile>;
  };
  const paramStates = new Map<MutationFilter | undefined, ParamState>();

  const mutatedCache = (filter: MutationFilter | undefined): Map<Symbol, Node | undefined> => {
    let cache = mutatedByFilter.get(filter);
    if (!cache) mutatedByFilter.set(filter, (cache = new Map()));
    return cache;
  };

  const paramState = (filter: MutationFilter | undefined): ParamState => {
    let state = paramStates.get(filter);
    if (!state) {
      paramStates.set(
        filter,
        (state = {
          byFile: new Map(),
          computing: new Set(),
          dirty: new Set(),
        }),
      );
    }
    return state;
  };

  /** The statically known key of a key expression: a literal, a const bound to one, or a `Symbol` member read. */
  const staticKeyArg = (node: Expression): string | undefined => staticKeyOf(ts, checker, canonical, unwrapped, node);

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
   * Every binding a member chain can denote an object through: the root
   * identifier plus, for each property link, the shorthand's *value* symbol —
   * `const holder = { row }` makes `holder.row` denote row's object, so a write
   * to `holder.row.id` (or `Object.defineProperty(holder.row, …)`) is a write
   * into row's object too.
   */
  /**
   * The symbols the OUTERMOST member of a property access denotes: the property
   * symbol and, for a shorthand (`{ row }`), the value binding it re-exports —
   * `holder.row` denotes row's object. The root is deliberately excluded: a
   * link whose only target symbol is its root denotes a member OF that object,
   * not the object itself.
   */
  const memberSymbolsOf = (node: import('typescript').PropertyAccessExpression): Set<Symbol> => {
    const out = new Set<Symbol>();
    const property = checker.getSymbolAtLocation(node.name);
    if (!property) return out;
    const canonicalProperty = canonical(property);
    if (canonicalProperty) out.add(canonicalProperty);
    for (const decl of property.declarations ?? []) {
      if (ts.isShorthandPropertyAssignment(decl)) {
        const value = checker.getShorthandAssignmentValueSymbol(decl);
        const canonicalValue = value ? canonical(value) : undefined;
        if (canonicalValue) out.add(canonicalValue);
      }
    }
    return out;
  };

  /**
   * Matches a write target against the tracked objects. Only prefixes that
   * DENOTE an object count: the root, or a property-access link (an element
   * access denotes a member of the object before it, not that object). The
   * longest matching prefix wins, and `chain` is what remains of the write's
   * member chain after it — the members written inside the matched object.
   */
  const matchTarget = (
    node: Expression,
    targets: Set<Symbol>,
  ): { readonly chain: (string | undefined)[] } | undefined => {
    const links: { node: Expression; key: string | undefined; closesObject: boolean }[] = [];
    let current = unwrapped(node);
    while (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current)) {
      const isProperty = ts.isPropertyAccessExpression(current);
      const key = isProperty
        ? (current as import('typescript').PropertyAccessExpression).name.text
        : staticKeyArg((current as import('typescript').ElementAccessExpression).argumentExpression);
      links.unshift({ node: current, key, closesObject: isProperty });
      current = unwrapped(current.expression);
    }
    let best: { chain: (string | undefined)[] } | undefined;
    if (ts.isIdentifier(current)) {
      const rootSymbol = canonical(checker.getSymbolAtLocation(current));
      if (rootSymbol && targets.has(rootSymbol)) best = { chain: links.map((link) => link.key) };
    }
    for (let index = 0; index < links.length; index++) {
      const link = links[index];
      if (!link.closesObject) continue;
      // Only a MEMBER symbol of the link can make the prefix denote the target's
      // object; a match through the link's root is just the root match again
      // with an empty remainder, which would misread `row.n++` as a link write.
      const members = ts.isPropertyAccessExpression(link.node) ? memberSymbolsOf(link.node) : new Set<Symbol>();
      for (const symbol of members) {
        if (targets.has(symbol)) {
          best = { chain: links.slice(index + 1).map((next) => next.key) };
          break;
        }
      }
    }
    return best;
  };

  /**
   * Every write into any of `targets` inside `subtree`, each with the member
   * chain relative to the matched target: a member assignment, a `delete`, an
   * `++`/`--`, or a mutator call whose target is a member of a target. With
   * `filter`, a write whose key is statically known and safe does not count.
   * The chain of a mutator call on the bare target (`defineProperty(o, …)`) is
   * empty; the keyed mutator's own key is the write's last element for the
   * filter, and — for a rest parameter — the element index of the write.
   */
  const writesInto = (
    targets: Set<Symbol>,
    subtree: Node,
    filter: MutationFilter | undefined,
  ): { node: Node; chain: readonly (string | undefined)[] }[] => {
    const found: { node: Node; chain: readonly (string | undefined)[] }[] = [];
    /** The expression denotes one of the targets, member or not: `o` in `defineProperty(o, …)`. */
    const rootsAt = (node: Expression): boolean => matchTarget(node, targets) !== undefined;
    /** A write target must be a member: `attrs[key] = v`, never a bare binding. */
    const hits = (node: Expression): { chain: (string | undefined)[] } | undefined => {
      const target = unwrapped(node);
      if (!ts.isPropertyAccessExpression(target) && !ts.isElementAccessExpression(target)) return undefined;
      // A match whose remaining chain is empty means the write replaces that
      // link itself (`box.attrs = …` writes box's property, not into the object
      // the shorthand `attrs` names), so it is not a write into the target.
      const match = matchTarget(target, targets);
      return match && match.chain.length > 0 ? match : undefined;
    };
    const keyIsSafe = (node: Expression, chain: readonly (string | undefined)[]): boolean => {
      if (!filter?.keyIsSafe) return false;
      return filter.keyIsSafe(staticMemberKey(node), node, chain);
    };
    const argKeyIsSafe = (call: import('typescript').CallExpression): boolean => {
      if (!filter?.keyIsSafe || !call.arguments[1]) return false;
      const match = matchTarget(call.arguments[0], targets);
      return filter.keyIsSafe(staticKeyArg(call.arguments[1]), call, match ? [...match.chain, staticKeyArg(call.arguments[1])] : []);
    };
    const walk = (node: Node): void => {
      if (ts.isCallExpression(node) && node.arguments.length) {
        const callee = node.expression.getText();
        if (MUTATOR_CALLS.has(callee) && rootsAt(node.arguments[0])) {
          // `Object.defineProperty(o, 'title', …)` names its key; a write to a
          // safe key cannot add the policed attribute. The other mutators can
          // carry it (a source object, a prototype) and always count.
          if (KEYED_MUTATOR_CALLS.has(callee) && argKeyIsSafe(node)) {
            // fall through to the children
          } else {
            found.push({ node, chain: matchTarget(node.arguments[0], targets)?.chain ?? [] });
            return;
          }
        }
      }
      if (ts.isBinaryExpression(node)) {
        const kind = node.operatorToken.kind;
        if (kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment) {
          const match = hits(node.left);
          if (match && !keyIsSafe(node.left, match.chain)) {
            found.push({ node: node.left, chain: match.chain });
            return;
          }
        }
      }
      if (ts.isDeleteExpression(node)) {
        const match = hits(node.expression);
        if (match && !keyIsSafe(node.expression, match.chain)) {
          found.push({ node: node.expression, chain: match.chain });
          return;
        }
      }
      if (
        (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
        (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)
      ) {
        const match = hits(node.operand);
        if (match && !keyIsSafe(node.operand, match.chain)) {
          found.push({ node: node.operand, chain: match.chain });
          return;
        }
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
  type MutableEntry = { indexes: Set<number>; rest: Set<number>; restArgs: Map<number, { args: Set<number>; any: boolean }> };

  const mergeEntries = (into: MutableEntry, other: MutableEntry): MutableEntry => {
    for (const index of other.indexes) into.indexes.add(index);
    for (const index of other.rest) into.rest.add(index);
    for (const [index, info] of other.restArgs) {
      const current = into.restArgs.get(index) ?? { args: new Set<number>(), any: false };
      for (const arg of info.args) current.args.add(arg);
      current.any = current.any || info.any;
      into.restArgs.set(index, current);
    }
    return into;
  };

  /**
   * The mutating-parameter entry of a callee symbol, resolved ACROSS module
   * boundaries: `import { decorate } from './markers'` canonicalizes to the
   * declaration in the other file, and that file's own analysis decides what
   * the parameters receive — `decorate(attrs, key)` called in one module is
   * seen from the call in another.
   */
  const entryFor = (callee: Symbol | undefined, filter: MutationFilter | undefined, visiting: Set<Symbol>): MutableEntry | undefined => {
    const target = canonical(callee);
    if (!target || visiting.has(target)) return undefined;
    visiting.add(target);
    let result: MutableEntry | undefined;
    for (const decl of target.declarations ?? []) {
      const declFile = decl.getSourceFile();
      // Library and package declarations (lib.d.ts, node_modules) are never
      // analysed: their bodies are not in the program as source.
      if (declFile.isDeclarationFile || /node_modules/.test(declFile.fileName)) continue;
      const local = mutatingParams(declFile, filter).get(target);
      if (local) result = result ? mergeEntries(result, local) : local;
    }
    visiting.delete(target);
    return result;
  };

  /**
   * Recomputes every file whose cached map may rest on a partial read until a
   * full pass changes nothing. Import cycles make this necessary: while file A
   * is still being computed, a re-entrant read of A (from B, which A imports)
   * returns A's partial map, so B's cached result can be incomplete — the
   * entries only grow, so the loop terminates.
   */
  const settle = (filter: MutationFilter | undefined): boolean => {
    const state = paramState(filter);
    let recomputed = false;
    for (let guard = 0; state.dirty.size && guard < 100; guard++) {
      const pending = [...state.dirty];
      state.dirty.clear();
      for (const file of pending) {
        state.byFile.delete(file);
        mutatingParams(file, filter);
        recomputed = true;
      }
    }
    return recomputed;
  };

  const mutatingParams = (
    file: import('typescript').SourceFile,
    filter: MutationFilter | undefined,
  ): Map<Symbol, MutableEntry> => {
    const state = paramState(filter);
    const byFile = state.byFile;
    if (state.computing.has(file)) {
      // Re-entrant read inside an import cycle: hand over the partial map, but
      // mark every file on the stack (they may have consumed the partial) for
      // recomputation once the stack unwinds.
      state.dirty.add(file);
      for (const computing of state.computing) state.dirty.add(computing);
      let partial = byFile.get(file);
      if (!partial) byFile.set(file, (partial = new Map()));
      return partial;
    }
    const cached = byFile.get(file);
    if (cached && !state.dirty.has(file)) return cached;
    state.computing.add(file);
    try {
    const functions = new Map<Symbol, { groups: { symbols: Symbol[]; decl: import('typescript').ParameterDeclaration }[]; body: Node | undefined }>();
    const collect = (node: Node): void => {
      if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node)) {
        // A named function, a function expression / arrow assigned to a const,
        // and a NAMED function expression assigned to a const: the call goes
        // through the variable binding, so both names must resolve to the body
        // (`const decorate = function named(dst) { … }; decorate(attrs)`).
        const names: import('typescript').Identifier[] = [];
        if (node.name && ts.isIdentifier(node.name)) names.push(node.name);
        if (ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name)) names.push(node.parent.name);
        const groups = node.parameters.map((parameter) => ({ symbols: paramSymbols(parameter), decl: parameter }));
        for (const nameIdentifier of names) {
          const symbol = canonical(checker.getSymbolAtLocation(nameIdentifier));
          if (symbol) functions.set(symbol, { groups, body: node.body });
        }
      }
      ts.forEachChild(node, collect);
    };
    collect(file);
    const mutated = new Map<Symbol, MutableEntry>();
    // Published BEFORE the fixpoint: a cross-file pass-through can re-enter
    // mutatingParams for this same file while it is still being built, and the
    // map is mutated in place, so the re-entrant call sees the work so far.
    byFile.set(file, mutated);
    for (const [fn, info] of functions) {
      const entry: MutableEntry = { indexes: new Set<number>(), rest: new Set<number>(), restArgs: new Map() };
      // The index is the PARAMETER position, not a flattened binding index:
      // `function decorate({ x, y }, dst)` destructures two bindings out of
      // parameter 0, but the write into `dst` is argument position 1.
      info.groups.forEach((group, index) => {
        if (!group.symbols.length) return;
        const targets = new Set<Symbol>();
        for (const symbol of group.symbols) {
          for (const alias of aliasesOf(symbol, group.decl)) targets.add(alias);
        }
        // A rest parameter (`...items`) collects the call's arguments from its
        // position on: `items[1][key] = v` writes into the argument passed at
        // index `position + 1`, so the element index selects the argument, not
        // a member of the array — the filter sees the write's chain without
        // that first element, and the element itself maps to the argument.
        const isRest = group.decl.dotDotDotToken !== undefined;
        const groupFilter =
          isRest && filter
            ? {
                keyIsSafe: (key: string | undefined, write: Node, chain: readonly (string | undefined)[]) =>
                  filter.keyIsSafe!(key, write, chain.length > 1 ? chain.slice(1) : chain),
              }
            : filter;
        if (!info.body) return;
        const writes = writesInto(targets, info.body, groupFilter);
        if (!writes.length) return;
        entry.indexes.add(index);
        if (!isRest) return;
        entry.rest.add(index);
        const args = new Set<number>();
        let any = false;
        /** The element index when the key is a canonical non-negative integer literal. */
        const elementIndexOf = (key: string | undefined): number | undefined => {
          if (key === undefined) return undefined;
          const asNumber = Number(key);
          return Number.isInteger(asNumber) && asNumber >= 0 && String(asNumber) === key ? asNumber : undefined;
        };
        for (const write of writes) {
          const staticIndex = elementIndexOf(write.chain[0]);
          if (staticIndex !== undefined) {
            args.add(index + staticIndex);
            continue;
          }
          if (
            write.chain.length === 0 &&
            ts.isCallExpression(write.node) &&
            write.node.arguments.length >= 2 &&
            KEYED_MUTATOR_CALLS.has(write.node.expression.getText())
          ) {
            // A keyed mutator on the bare rest array: its key IS the element index.
            const keyIndex = elementIndexOf(staticKeyArg(write.node.arguments[1]));
            if (keyIndex !== undefined) {
              args.add(index + keyIndex);
              continue;
            }
          }
          // A runtime or named index can hit any argument from the position on.
          any = true;
        }
        entry.restArgs.set(index, { args, any });
      });
      if (entry.indexes.size) mutated.set(fn, entry);
    }
    // Pass-through: F hands its parameter to G at an index G mutates — G may
    // live in another module (an imported helper), resolved through entryFor.
    let changed = true;
    while (changed) {
      changed = false;
      for (const [fn, info] of functions) {
        if (!info.body) continue;
        const entry = mutated.get(fn) ?? { indexes: new Set<number>(), rest: new Set<number>(), restArgs: new Map() };
        const passThrough = (node: Node): void => {
          if (ts.isCallExpression(node)) {
            const callee = calleeResolver(node.expression);
            const calleeMutated = callee ? entryFor(callee, filter, new Set()) : undefined;
            if (calleeMutated) {
              info.groups.forEach((group, index) => {
                for (const mutatedIndex of calleeMutated.indexes) {
                  // The callee's rest mapping picks the ARGUMENT indexes of this
                  // call it writes into (`inner(...items)` writing `items[1]`
                  // hits argument 1, whatever parameter position it is), and a
                  // spread argument maps further onto its tuple's elements.
                  for (const argIndex of callArgIndexes(calleeMutated, mutatedIndex, argCount(node))) {
                    const resolved = argumentAt(node, argIndex);
                    const args = resolved === 'any' ? [...node.arguments] : resolved;
                    if (resolved === 'any' || args.some((arg) => group.symbols.some((param) => symbolOf(arg) === param))) {
                      if (!entry.indexes.has(index)) {
                        entry.indexes.add(index);
                        if (group.decl.dotDotDotToken) {
                          entry.rest.add(index);
                          // The forwarded rest arguments land wholesale in G.
                          entry.restArgs.set(index, { args: new Set<number>(), any: true });
                        }
                        changed = true;
                      }
                      break;
                    }
                  }
                }
              });
            }
          }
          ts.forEachChild(node, passThrough);
        };
        passThrough(info.body);
        if (entry.indexes.size) mutated.set(fn, entry);
      }
    }
    return mutated;
    } finally {
      state.computing.delete(file);
    }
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
    // Warm the per-file analysis; cross-file callees resolve through entryFor.
    mutatingParams(file, filter);
    const rootsAt = (node: Expression): boolean => matchTarget(node, aliases) !== undefined;
    const hits = (node: Expression): { chain: (string | undefined)[] } | undefined => {
      const target = unwrapped(node);
      if (!ts.isPropertyAccessExpression(target) && !ts.isElementAccessExpression(target)) return undefined;
      const match = matchTarget(target, aliases);
      return match && match.chain.length > 0 ? match : undefined;
    };
    const keyIsSafe = (node: Expression, chain: readonly (string | undefined)[]): boolean => {
      if (!filter?.keyIsSafe) return false;
      return filter.keyIsSafe(staticMemberKey(node), node, chain);
    };
    const argKeyIsSafe = (call: import('typescript').CallExpression): boolean => {
      if (!filter?.keyIsSafe || !call.arguments[1]) return false;
      const match = matchTarget(call.arguments[0], aliases);
      const key = staticKeyArg(call.arguments[1]);
      return filter.keyIsSafe(key, call, match ? [...match.chain, key] : []);
    };
    let found: Node | undefined;
    const walk = (node: Node): void => {
      if (found) return;
      if (ts.isCallExpression(node) && node.arguments.length && rootsAt(node.arguments[0])) {
        const callee = node.expression.getText();
        if (MUTATOR_CALLS.has(callee)) {
          // A keyed mutator naming a safe key cannot add the policed attribute;
          // the other mutators can carry it and always count.
          if (!(KEYED_MUTATOR_CALLS.has(callee) && argKeyIsSafe(node))) {
            found = node;
            return;
          }
        }
      }
      if (ts.isCallExpression(node)) {
        // A function the object is passed to, at an index it writes into —
        // local or IMPORTED, namespace member included (`install(row)` runs
        // `Object.defineProperty(o, …)` on row's object, and the import or
        // namespace resolves to the helper's own file). A destructured
        // parameter is fed by an object literal (`install({ box })`), so the
        // argument's properties are checked for the target too. A rest
        // parameter maps a write into `items[1]` to the argument at index 1,
        // and a spread argument (`f(...args)`) maps onto the tuple's elements.
        const callee = calleeResolver(node.expression);
        const entry = callee ? entryFor(callee, filter, new Set()) : undefined;
        if (entry) {
          for (const index of entry.indexes) {
            const candidates = callArgIndexes(entry, index, argCount(node));
            for (const argIndex of candidates) {
              const resolved = argumentAt(node, argIndex);
              // An unresolvable spread can carry the write into any argument.
              if (resolved === 'any') {
                found = node;
                return;
              }
              for (const arg of resolved) {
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
        }
      }
      if (ts.isBinaryExpression(node)) {
        const kind = node.operatorToken.kind;
        if (kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment) {
          const match = hits(node.left);
          if (match && !keyIsSafe(node.left, match.chain)) {
            found = node.left;
            return;
          }
        }
      }
      if (ts.isDeleteExpression(node)) {
        const match = hits(node.expression);
        if (match && !keyIsSafe(node.expression, match.chain)) {
          found = node.expression;
          return;
        }
      }
      if (
        (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
        (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)
      ) {
        const match = hits(node.operand);
        if (match && !keyIsSafe(node.operand, match.chain)) {
          found = node.operand;
          return;
        }
      }
      ts.forEachChild(node, walk);
    };
    // An import cycle can leave a callee's cached map partial while it was
    // still being computed; `settle` recomputes those files, and a re-walk
    // then sees the completed entries.
    for (let round = 0; round < 5; round++) {
      mutatingParams(file, filter);
      const recomputed = settle(filter);
      found = undefined;
      walk(file);
      if (found || !recomputed) break;
    }
    cache.set(symbol, found);
    return found;
  };

  return {
    mutationOf,
    mutatingParamsOf: (file, filter) => {
      const map = mutatingParams(file, filter);
      settle(filter);
      return paramState(filter).byFile.get(file) ?? map;
    },
    mutatingEntryOf: (callee, filter) => {
      const entry = entryFor(callee, filter, new Set());
      if (settle(filter)) return entryFor(callee, filter, new Set()) ?? entry;
      return entry;
    },
  };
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
  const calleeResolver = makeCalleeResolver({ ts, checker, canonical, unwrapped });
  const { argumentAt, argCount } = makeCallArgsResolver({ ts, checker, canonical, unwrapped });
  const isMutated = (symbol: Symbol, declaration: import('typescript').VariableDeclaration): boolean =>
    mutationTracker.mutationOf(symbol, declaration) !== undefined;

  /**
   * Whether a class constructor changes what instance reads can run: a
   * `return` of anything but `this` replaces the constructed object (a
   * `return new Proxy(this, handler)` makes every later member read run the
   * handler's get trap), and a mutator on `this` (`Object.defineProperty(this,
   * 'id', { get })`) installs an accessor while the class body still reads as a
   * plain readonly field. Closures defined in the constructor run later, not
   * at construction, so they are not descended into.
   */
  /**
   * A helper the constructor passes `this` to counts only when it runs a
   * mutator on the parameter (`install(this)` with `Object.defineProperty(o,
   * 'id', …)` installs an accessor exactly like the inline form); a plain field
   * write (`o.key = …`) changes no read semantics, which is why the direct
   * check below ignores `this.key = …` too.
   */
  const constructorParamFilter: MutationFilter = {
    keyIsSafe: (_key, write) => !ts.isCallExpression(write),
  };

  const constructorEffectful = (cls: import('typescript').ClassDeclaration): boolean => {
    for (const member of cls.members) {
      if (!ts.isConstructorDeclaration(member) || !member.body) continue;
      const body = member.body;
      // Aliases of `this` inside the constructor: `const instance = this` makes
      // a write through `instance` a write on the constructed object.
      const thisAliases = new Set<Symbol>();
      let aliasesChanged = true;
      while (aliasesChanged) {
        aliasesChanged = false;
        const collectAliases = (node: Node): void => {
          if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
            const init = unwrapped(node.initializer);
            let initIsThis = init.kind === ts.SyntaxKind.ThisKeyword;
            if (!initIsThis && ts.isIdentifier(init)) {
              const initSymbol = canonical(checker.getSymbolAtLocation(init));
              initIsThis = initSymbol !== undefined && thisAliases.has(initSymbol);
            }
            if (initIsThis) {
              const symbol = canonical(checker.getSymbolAtLocation(node.name));
              if (symbol && !thisAliases.has(symbol)) {
                thisAliases.add(symbol);
                aliasesChanged = true;
              }
            }
          }
          ts.forEachChild(node, collectAliases);
        };
        collectAliases(body);
      }
      const isThis = (expression: Expression, thisIsInstance: boolean): boolean => {
        const node = unwrapped(expression);
        // A `this` keyword denotes the constructed object only where it still
        // has the constructor's receiver: the constructor body or an arrow
        // nested in it. A plain function called as `f()` (an IIFE included)
        // has its own receiver — `undefined` in a module — so its `this` is
        // not the instance. Aliases (`const instance = this`) are variables:
        // a nested function closing over one still writes the instance.
        if (node.kind === ts.SyntaxKind.ThisKeyword) return thisIsInstance;
        if (ts.isIdentifier(node)) {
          const symbol = canonical(checker.getSymbolAtLocation(node));
          return symbol !== undefined && thisAliases.has(symbol);
        }
        return false;
      };
      // A function the constructor passes `this` to runs its body on the
      // constructed object: `install(this)` is the inline mutator with extra
      // steps — local or IMPORTED, namespace member included, the callee
      // resolves to its own file.
      let effectful = false;
      /** Function bodies already descended into: recursion (direct or mutual) must not re-enter. */
      const visited = new Set<Node>();
      /**
       * `walk` descends into a nested function body only when that function
       * RUNS at construction: an IIFE (`(() => { … })()`) or a call to a
       * function the constructor actually invokes (`const f = () => { … };
       * f()`). A merely DECLARED closure runs later, so it is not descended
       * into. `inCtor` marks the constructor's own body: only its `return`
       * replaces the constructed object. `thisIsInstance` tracks whether a
       * `this` keyword at this point still denotes the constructed object.
       */
      const walk = (node: Node, inCtor: boolean, thisIsInstance: boolean): void => {
        if (effectful) return;
        if (node !== body && ts.isFunctionLike(node)) return;
        if (inCtor && ts.isReturnStatement(node) && node.expression && unwrapped(node.expression).kind !== ts.SyntaxKind.ThisKeyword) {
          effectful = true;
          return;
        }
        if (
          ts.isCallExpression(node) &&
          node.arguments.length &&
          MUTATOR_CALLS.has(node.expression.getText()) &&
          isThis(node.arguments[0], thisIsInstance)
        ) {
          effectful = true;
          return;
        }
        if (ts.isCallExpression(node)) {
          const calleeNode = unwrapped(node.expression);
          const callee = calleeResolver(node.expression);
          if (callee) {
            const entry = mutationTracker.mutatingEntryOf(callee, constructorParamFilter);
            if (entry) {
              for (const index of entry.indexes) {
                const candidates = callArgIndexes(entry, index, argCount(node));
                for (const argIndex of candidates) {
                  const resolved = argumentAt(node, argIndex);
                  const args = resolved === 'any' ? node.arguments : resolved;
                  if (args.some((arg) => isThis(arg, thisIsInstance))) {
                    effectful = true;
                    return;
                  }
                }
              }
            }
            // The constructor CALLS this function, so its body runs now: descend
            // into it — once per body, so a recursive callee cannot overflow.
            for (const decl of callee.declarations ?? []) {
              let fn: Node | undefined;
              if (ts.isFunctionDeclaration(decl)) fn = decl;
              else if (ts.isVariableDeclaration(decl) && decl.initializer) {
                const init = unwrapped(decl.initializer);
                if (ts.isFunctionLike(init)) fn = init;
              }
              const fnBody = fn ? (fn as unknown as { body?: Node }).body : undefined;
              if (fnBody && !visited.has(fnBody)) {
                visited.add(fnBody);
                // Only an arrow captures the constructor's `this`.
                const capturesThis = ts.isArrowFunction(fnBody.parent);
                walk(fnBody, false, thisIsInstance && capturesThis);
                if (effectful) return;
              }
            }
          } else if (ts.isFunctionLike(calleeNode)) {
            // An immediately invoked function expression.
            const iifeBody = (calleeNode as unknown as { body?: Node }).body;
            if (iifeBody && !visited.has(iifeBody)) {
              visited.add(iifeBody);
              walk(iifeBody, false, thisIsInstance && ts.isArrowFunction(calleeNode));
              if (effectful) return;
            }
          }
        }
        ts.forEachChild(node, (child) => walk(child, inCtor, thisIsInstance));
      };
      walk(body, true, true);
      if (effectful) return true;
    }
    return false;
  };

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
        // The constructor decides what `new` returns: `return new Proxy(this,
        // handler)` makes every later read run the trap, and
        // `Object.defineProperty(this, 'id', { get })` installs an accessor
        // while the class body still reads as a plain readonly field.
        if (constructorEffectful(classDecl)) return { literals: [], reassignable: true };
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
      // The callee can be spelled `Proxy.revocable` or `Proxy['revocable']` -
      // both are static members of Proxy and both return a proxy.
      const callee = unwrapped(node.expression);
      const isProxyStatic =
        (ts.isPropertyAccessExpression(callee) && callee.expression.getText() === 'Proxy') ||
        (ts.isElementAccessExpression(callee) &&
          callee.expression.getText() === 'Proxy' &&
          staticAccessKey(callee.argumentExpression) !== undefined);
      if (isProxyStatic) return { literals: [], reassignable: true };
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
