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

const MAX_DEPTH = 12;
const MAX_TEXT = 60;

export const makePurityProver = (context: PurityContext) => {
  const { ts, checker, unwrapped, resolveHelper, canonical, isGeneratedRegistryRoot } = context;
  const isRegistryChain = context.isRegistryChain ?? (() => false);

  const sourceText = (node: Node): string => {
    const raw = node.getText();
    return raw.length > MAX_TEXT ? `${raw.slice(0, MAX_TEXT - 3)}...` : raw;
  };

  const reject = (node: Node, reason: string): PurityVerdict => ({ ok: false, node, reason });

  /**
   * True when the value can only become a string through the language's own
   * conversion: a primitive, or a union of primitives. An object - a class
   * instance or an array - may define `toString`, which the stamp's template
   * would run and the removal would delete with it.
   *
   * `any` and `unknown` are NOT primitives: they hide a value of any shape, and
   * `retryId(\`${key}\`)` with `key: unknown` ran the object's own `toString` in
   * the E2E lane only.
   */
  const convertsToStringOnly = (expression: Expression, depth = 0): boolean => {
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
    /** The binding may hold something else at stamp time, so no literal clears it. */
    readonly reassignable: boolean;
  }

  const NONE: Reached = { literals: [], reassignable: false };
  const propValues = context.propValues ?? (() => []);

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

    const union = (values: readonly Reached[]): Reached => ({
      literals: values.flatMap((value) => value.literals),
      reassignable: values.some((value) => value.reassignable),
    });

    if (ts.isConditionalExpression(node)) {
      return union([objectValues(node.whenTrue, depth + 1), objectValues(node.whenFalse, depth + 1)]);
    }

    if (ts.isIdentifier(node)) {
      const symbol = canonical(checker.getSymbolAtLocation(node));
      const declaration = symbol?.valueDeclaration;
      if (!declaration) return NONE;
      if (ts.isVariableDeclaration(declaration)) {
        if (!declaration.initializer) return NONE;
        // Only a const can be assumed to still hold this value at stamp time.
        if ((ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const) === 0) {
          return { literals: [], reassignable: true };
        }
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
   * True when reading `name` off `base` reaches a getter, a spread or a computed
   * key **in this program**. A structural type hides the implementation: `const
   * row: { id: string } = { get id() { mark() } }` reads like a plain field, so
   * the type alone cannot clear the read - the concrete object has to be
   * inspected, wherever it was built. A value that arrives from elsewhere (an
   * import, an API result) is not constructed here and stays a data read.
   */
  const hasHiddenAccessor = (base: Expression, name: import('typescript').PropertyName, depth = 0): boolean => {
    const reach = objectValues(base, depth);
    // A binding that may have been reassigned cannot be cleared by the literal
    // it was initialised with.
    if (reach.reassignable) return true;
    const wanted = memberName(name);
    for (const literal of reach.literals) {
      for (const property of literal.properties) {
        // Anything can arrive through a spread, and a computed key can be anything.
        if (ts.isSpreadAssignment(property) || ts.isComputedPropertyName(property.name)) return true;
        if (wanted !== undefined && memberName(property.name) !== wanted) continue;
        if (ts.isGetAccessorDeclaration(property)) return true;
        if (ts.isPropertyAssignment(property)) break;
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
      const declaration = canonical(checker.getSymbolAtLocation(node))?.valueDeclaration;
      if (declaration && ts.isVariableDeclaration(declaration) && declaration.initializer) {
        // Only a const can be assumed to still hold this value at stamp time.
        return (ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const) !== 0
          ? isPlainData(declaration.initializer, depth + 1)
          : false;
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
        if (!convertsToStringOnly(span.expression)) {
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
      if (accessor || hasHiddenAccessor(node.expression, node.name)) {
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
      if (!index || !isPlainData(unwrapped(index))) {
        return reject(node, `"${sourceText(node)}" uses a computed index; pass a plain value instead`);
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
      // `obj + ''` is an implicit ToPrimitive: the value's own `toString` or
      // `valueOf` runs inside the stamp and leaves with it. A primitive or plain
      // data converts with the language's rules and nothing else to run.
      if (node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
        for (const side of [node.left, node.right]) {
          if (!convertsToStringOnly(side)) {
            return reject(
              side,
              `"${sourceText(node)}" converts "${sourceText(side)}" to a primitive inside the stamp and may run its own toString(); pass a plain value instead`,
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
