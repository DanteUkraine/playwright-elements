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
 * The first argument must be a string literal obeying the path grammar. The
 * optional second argument must be a simple identifier resolving (through the
 * TS checker, not just the AST shape) to a `string`-typed parameter of the
 * current function or a local `const` initialized before the stamp; `any`,
 * potentially uninitialized values, property reads, calls, templates,
 * assignments, conditionals and wrappers are rejected.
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

/** string, string literal, or a union made only of those — never `any`. */
const isStringLike = (ts: TsApi, type: Type): boolean => {
  if (type.flags & ts.TypeFlags.Any) return false;
  if (type.flags & (ts.TypeFlags.String | ts.TypeFlags.StringLiteral)) return true;
  if (type.flags & ts.TypeFlags.Union) {
    return (type as unknown as { types: Type[] }).types.every((part) => isStringLike(ts, part));
  }
  return false;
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
    if (param && ts.isParameter(param) && param.parent === fn) {
      bound = true;
    } else if (
      declaration &&
      ts.isVariableDeclaration(declaration) &&
      ts.isVariableDeclarationList(declaration.parent) &&
      (declaration.parent.flags & ts.NodeFlags.Const) !== 0 &&
      declaration.initializer !== undefined &&
      isInside(declaration, fn) &&
      declaration.getStart(sourceFile) < call.getStart(sourceFile)
    ) {
      bound = true;
    }
    if (!bound) {
      const what = declaration ? ts.SyntaxKind[declaration.kind] : 'an unresolved symbol';
      error(
        'MACRO_KEY_BINDING',
        keyIdent,
        `the instance key ${JSON.stringify(keyIdent.text)} must resolve to a parameter of the current function or a local const initialized before the stamp in this function (found ${what}); a const declared after the stamp, a let, an import or a module-level binding is not accepted`,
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

  const handleOpeningElement = (
    opening: import('typescript').JsxOpeningElement | import('typescript').JsxSelfClosingElement,
  ): void => {
    for (const property of opening.attributes.properties) {
      if (ts.isJsxAttribute(property) && property.name.getText(sourceFile) === attribute) {
        error(
          'RAW_ATTRIBUTE',
          property,
          `an explicit ${attribute} in JSX is not allowed in macro mode; use the reserved stamp instead: {...${TEST_ID_MACRO_NAME}("<path>")} as the last spread on this element`,
        );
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
