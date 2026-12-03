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
        const verdict = prove(span.expression, depth + 1);
        if (!verdict.ok) return verdict;
      }
      return { ok: true };
    }
    if (ts.isPropertyAccessExpression(node)) {
      if (node.questionDotToken) {
        return reject(node, `"${sourceText(node)}" is an optional read that may be skipped; pass a plain value instead`);
      }
      // A data field read is not an effect; only a real accessor can run code.
      const property = checker.getSymbolAtLocation(node.name);
      const accessor = (property?.declarations ?? []).some((decl) => ts.isGetAccessorDeclaration(decl));
      if (accessor) {
        return reject(
          node,
          `"${sourceText(node)}" reads a getter that may run code; compute it into a const before the element`,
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
