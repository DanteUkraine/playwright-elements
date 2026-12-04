/**
 * `discover` — JSX inventory (node-only, read-only).
 *
 * Reports `registered | candidate | missing | unresolved` for every JSX
 * element: real `testIdProps` / `defineTestId` uses, legacy `ids.*`, plain
 * local consts, literal `data-testid` and `sid(...)` as candidates. `registered`
 * means a static binding to a registry entry — not DOM-level validity. Tracing
 * is depth-limited; forwarding, HOCs, portals, conditional rendering, computed
 * paths and runtime props are reported only as far as proven. `.map()` and
 * React `key` never define an ID. Unknown results stay in the report.
 */

import { relative, resolve } from 'node:path';
import type { Ts } from './tsload';
import { isKey, pathKey, type Entry, type Key } from './model';
import { makeHelperResolver } from './resolve';

type Node = import('typescript').Node;
type Expression = import('typescript').Expression;
type SourceFile = import('typescript').SourceFile;

export interface DiscoverRecord {
  readonly location: string;
  readonly element: string;
  readonly status: 'registered' | 'candidate' | 'missing' | 'unresolved';
  readonly path?: string[];
  readonly key?: string;
  readonly candidate?: { type: 'static'; value: string };
  readonly reason?: string;
}

const INTERACTIVE = new Set(['a', 'button', 'form', 'input', 'select', 'textarea']);
const EXEMPT = /^(?:App|StrictMode)$|(?:Provider|Boundary|Probe)$/;
const MAX_DEPTH = 8;

export function discover(
  ts: Ts,
  program: import('typescript').Program,
  root: string,
  files: readonly string[],
  entries: readonly Entry[],
  outFile: string,
  attribute: string,
): DiscoverRecord[] {
  const checker = program.getTypeChecker();
  const resolveHelper = makeHelperResolver(ts, checker);
  const available = new Map(entries.map((entry) => [pathKey(entry.path), entry]));
  // A path declared twice is rejected by generate, so discover must not report
  // a stamp bound to it as cleanly registered.
  const pathCounts = new Map<string, number>();
  for (const entry of entries) {
    const key = pathKey(entry.path);
    pathCounts.set(key, (pathCounts.get(key) ?? 0) + 1);
  }
  const duplicatedPaths = new Set([...pathCounts].filter(([, count]) => count > 1).map(([key]) => key));
  const wanted = new Set(files.map((f) => resolve(f)));
  const outReal = resolve(outFile);
  const results: DiscoverRecord[] = [];
  // A `let`/`var` that is written again does not statically hold its initialiser.
  const reassigned = new Set<import('typescript').Symbol>();
  for (const source of program.getSourceFiles()) {
    if (!wanted.has(resolve(source.fileName)) || source.isDeclarationFile) continue;
    const scanWrites = (node: Node): void => {
      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        node.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
        ts.isIdentifier(node.left)
      ) {
        const symbol = checker.getSymbolAtLocation(node.left);
        if (symbol) reassigned.add(symbol);
      }
      if (
        (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
        (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken) &&
        ts.isIdentifier(node.operand)
      ) {
        const symbol = checker.getSymbolAtLocation(node.operand);
        if (symbol) reassigned.add(symbol);
      }
      ts.forEachChild(node, scanWrites);
    };
    scanWrites(source);
  }

  const location = (source: SourceFile, node: Node): string => {
    const pos = source.getLineAndCharacterOfPosition(node.getStart(source));
    return `${relative(root, source.fileName).split('\\').join('/')}:${pos.line + 1}:${pos.character + 1}`;
  };
  const unwrapped = (node: Expression): Expression => {
    while (ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node)) node = node.expression;
    return node;
  };
  const literal = (node: Expression): Key | undefined => {
    const n = unwrapped(node);
    if (ts.isStringLiteralLike(n)) return n.text;
    if (ts.isNumericLiteral(n)) return Number(n.text);
    if (ts.isPrefixUnaryExpression(n) && n.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(n.operand)) return -Number(n.operand.text);
    return undefined;
  };

  // The shared resolver: named, aliased, namespace imports, re-export chains
  // (including `export *` through a barrel, which lands on the package's own
  // declaration file), and a shadowed local yielding undefined.

  /** Registry path of an expression like `ids.weather.hero` (via the generated module or local const chains). */
  const registryPath = (node: Expression, depth = 0): string[] | undefined => {
    if (depth >= MAX_DEPTH) return undefined;
    node = unwrapped(node);
    const path: string[] = [];
    while (ts.isPropertyAccessExpression(node) && !node.questionDotToken) {
      path.unshift(node.name.text);
      node = unwrapped(node.expression);
    }
    if (!ts.isIdentifier(node)) return undefined;
    let symbol = checker.getSymbolAtLocation(node);
    let landsInRegistry = false;
    const seen = new Set<unknown>();
    for (let hop = 0; hop < MAX_DEPTH && symbol && !seen.has(symbol); hop++) {
      seen.add(symbol);
      for (const decl of symbol.declarations ?? []) {
        if (resolve(decl.getSourceFile().fileName) === outReal) landsInRegistry = true;
      }
      if (symbol.flags & ts.SymbolFlags.Alias) {
        try {
          symbol = checker.getAliasedSymbol(symbol);
        } catch {
          break;
        }
      } else break;
    }
    if (!landsInRegistry) {
      // Follow const chains, including across files: a declaration initialized
      // with a literal defineTestId('a.b', ...) call contributes its path.
      const declaration = symbol?.valueDeclaration ?? symbol?.declarations?.[0];
      if (declaration && ts.isVariableDeclaration(declaration) && declaration.initializer) {
        // A `let` that is reassigned no longer holds its initialiser; reporting
        // the initial ID would be wrong after `id = defineTestId('c.d')`.
        if ((ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const) === 0 && symbol && reassigned.has(symbol)) {
          return undefined;
        }
        const init = unwrapped(declaration.initializer);
        if (ts.isCallExpression(init) && resolveHelper(init.expression) === 'defineTestId') {
          const first = init.arguments[0] && unwrapped(init.arguments[0]);
          const text = first && ts.isStringLiteralLike(first) ? first.text : undefined;
          if (text) {
            const base = text.split('.').filter(Boolean);
            if (base.length) return [...base, ...path];
          }
        }
        const base = registryPath(declaration.initializer, depth + 1);
        if (base) return [...base, ...path];
      }
      return undefined;
    }
    return path.length ? path : undefined;
  };

  for (const source of program.getSourceFiles()) {
    const file = resolve(source.fileName);
    if (!wanted.has(file) || source.isDeclarationFile) continue;
    if (!/\.[jt]sx$/.test(file) || /\.(test|spec)\.[jt]sx$/.test(file)) continue;
    const visit = (node: Node): void => {
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        const element = node.tagName.getText(source);
        const loc = location(source, node);
        let stamped = false;
        for (const attr of node.attributes.properties) {
          if (ts.isJsxAttribute(attr) && attr.name.getText(source) === attribute) {
            stamped = true;
            const init = attr.initializer;
            const value = init && (ts.isStringLiteral(init) ? init.text : ts.isJsxExpression(init) && init.expression ? literal(init.expression) : undefined);
            results.push(
              typeof value === 'string'
                ? { location: loc, element, status: 'candidate', candidate: { type: 'static', value } }
                : { location: loc, element, status: 'unresolved', reason: 'Computed raw test ID attribute' },
            );
            continue;
          }
          if (!ts.isJsxSpreadAttribute(attr)) continue;
          const spread = unwrapped(attr.expression);
          if (!ts.isCallExpression(spread) || resolveHelper(spread.expression) !== 'testIdProps') continue;
          stamped = true;
          const arg = spread.arguments[0] && unwrapped(spread.arguments[0]);
          const attributeArg = spread.arguments[1];
          if (spread.arguments.length > 2 || (attributeArg ? literal(attributeArg) !== attribute : attribute !== 'data-testid')) {
            results.push({ location: loc, element, status: 'unresolved', reason: 'The stamp does not use the configured test ID attribute' });
            continue;
          }
          if (!arg) {
            results.push({ location: loc, element, status: 'unresolved', reason: 'testIdProps without an ID argument' });
            continue;
          }
          // inline defineTestId('path', ...) optionally called with a key
          const inner = ts.isCallExpression(arg) ? arg : undefined;
          const rawCallee: Expression = inner ? inner.expression : arg;
          // `defineTestId('a.b')` used as the ID itself, or `defineTestId('a.b')(key)`:
          // the first form is the plain static stamp, and reading only the second
          // reported every inline static declaration as an unreadable path.
          const defineCall = ts.isCallExpression(rawCallee)
            ? rawCallee
            : inner && resolveHelper(rawCallee) === 'defineTestId'
              ? inner
              : undefined;
          const callee = defineCall ? unwrapped(defineCall.expression) : rawCallee;
          if (resolveHelper(callee) === 'defineTestId') {
            const pathArg = defineCall?.arguments[0];
            const text = pathArg && unwrapped(pathArg);
            const pathText = text && ts.isStringLiteralLike(text) ? text.text : undefined;
            const path = pathText?.split('.').filter(Boolean);
            const key = inner && inner !== defineCall ? inner.arguments[0]?.getText(source) : undefined;
            if (path?.length && path.every((s) => /^[A-Za-z_$][\w$]*$/.test(s))) {
              const entry = available.get(path.join('.'));
              results.push(
                duplicatedPaths.has(path.join('.'))
                  ? { location: loc, element, status: 'unresolved', path, reason: 'Duplicate declaration path; generate rejects the registry' }
                  : entry
                    ? { location: loc, element, status: 'registered', path, ...(key !== undefined && { key }) }
                    : { location: loc, element, status: 'unresolved', path, reason: 'Declaration path is not in the generated registry' },
              );
            } else {
              results.push({ location: loc, element, status: 'unresolved', reason: 'defineTestId path is not a string literal' });
            }
            continue;
          }
          const path = registryPath(inner ? inner.expression : arg);
          if (path?.length) {
            const entry = available.get(pathKey(path));
            const key = inner?.arguments[0]?.getText(source);
            let reason: string | undefined;
            if (!entry) reason = 'Registry path is not present in the generated registry';
            else if (duplicatedPaths.has(pathKey(path))) reason = 'Duplicate declaration path; generate rejects the registry';
            else if (entry.type === 'static' ? inner : !inner || inner.arguments.length !== 1 || inner.questionDotToken) {
              reason = 'Builder call does not match the registry entry type';
            }
            results.push({ location: loc, element, status: reason ? 'unresolved' : 'registered', path, ...(key !== undefined && { key }), ...(reason && { reason }) });
          } else if (inner && resolveHelper(inner.expression) === 'sid' && inner.arguments.length > 0 && inner.arguments.every((a) => isKey(literal(a)))) {
            // sid() drops empty parts at runtime: sid('card', '', 'title') is 'card-title'.
            const value = inner.arguments.map((a) => literal(a)).filter((p) => p !== undefined && p !== '').map(String).join('-');
            results.push({ location: loc, element, status: 'candidate', candidate: { type: 'static', value } });
          } else {
            results.push({ location: loc, element, status: 'unresolved', reason: 'Cannot resolve the ID expression to a declaration' });
          }
        }
        const last = element.split('.').at(-1)!;
        const required = INTERACTIVE.has(element) || ((element.includes('.') || /^[A-Z]/.test(element)) && !EXEMPT.test(last));
        if (!stamped && required) {
          results.push({ location: loc, element, status: 'missing', reason: 'No recognized test ID stamp; confirm forwarded props and scope' });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }

  return results.sort((a, b) => (a.location < b.location ? -1 : a.location > b.location ? 1 : 0));
}
