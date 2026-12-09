/**
 * Build-time import expansion (node-only).
 *
 * `import.meta.glob('./widgets/*.tsx')` and ``import(`./widgets/${name}.tsx`)``
 * are not runtime dynamism: Vite expands both into concrete module imports
 * before the bundle is written. The import walk in the plugin sees specifiers,
 * not patterns, so without this step those modules enter the graph unanalysed
 * and the strict build has to refuse the whole build - a false alarm for a
 * perfectly static application.
 *
 * The walk therefore resolves the same constructs Vite resolves. What stays
 * outside is what genuinely cannot be analysed: a specifier computed at runtime,
 * a glob requested as raw text (its content ships verbatim, so nothing can be
 * stripped from it), or a file that does not exist.
 */

import { existsSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import type { Ts } from '../cli/tsload';

type Node = import('typescript').Node;
type Expression = import('typescript').Expression;

/** Directories never worth walking: dependencies and build output. */
const SKIP_DIR = /^(?:node_modules|dist|build|out|coverage|\.git|\.next|\.turbo)$/;
const MAX_MATCHES = 2000;
const MAX_DEPTH = 12;

const escapeRe = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Glob to anchored RegExp: `*` stays inside one path segment, `**` crosses
 * segments (including zero, so `a/**\/b` matches `a/b`).
 */
export const globToRegExp = (pattern: string): RegExp => {
  const segments = pattern.split('/');
  let source = '';
  segments.forEach((segment, index) => {
    const last = index === segments.length - 1;
    if (segment === '**') {
      source += last ? '.*' : '(?:[^/]+/)*';
      return;
    }
    source += segment.split('*').map(escapeRe).join('[^/]*') + (last ? '' : '/');
  });
  return new RegExp(`^${source}$`);
};

/** Longest wildcard-free prefix of a pattern - where a walk can start. */
const staticBase = (pattern: string): string => {
  const segments = pattern.split('/');
  const cut = segments.findIndex((segment) => segment.includes('*'));
  return cut === -1 ? segments.slice(0, -1).join('/') : segments.slice(0, cut).join('/');
};

const walk = (dir: string, depth: number, acc: string[]): void => {
  if (depth > MAX_DEPTH || acc.length >= MAX_MATCHES) return;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (acc.length >= MAX_MATCHES) return;
    if (entry.name.startsWith('.') || SKIP_DIR.test(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, depth + 1, acc);
    else if (entry.isFile()) acc.push(full);
  }
};

/**
 * Normalizes a written pattern: `!` negation and `./` are ours to strip, a
 * leading `/` means the Vite project root rather than the importing file.
 */
const normalize = (pattern: string): { body: string; rooted: boolean } => {
  const clean = pattern.replace(/^!/, '').split(sep).join('/');
  if (clean.startsWith('/')) return { body: clean.slice(1), rooted: true };
  return { body: clean.replace(/^\.\//, ''), rooted: false };
};

/** The single path a pattern denotes, or a wildcard pattern for `*`-holes. */
const patternOf = (ts: Ts, node: Expression): string | undefined => {
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isTemplateExpression(node)) {
    let text = node.head.text;
    for (const span of node.templateSpans) text += `*${span.literal.text}`;
    return text;
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = patternOf(ts, node.left);
    const right = patternOf(ts, node.right);
    if (left === undefined && right === undefined) return undefined;
    // A dynamic operand becomes a wildcard: `import('./w/' + name + '.ts')`.
    return `${left ?? '*'}${right ?? '*'}`;
  }
  return undefined;
};

const isImportMeta = (ts: Ts, node: Node): boolean =>
  ts.isMetaProperty(node) &&
  node.keywordToken === ts.SyntaxKind.ImportKeyword &&
  node.name.text === 'meta';

/** `{ as: 'raw' }` / `{ query: '?raw' }`: the file ships as text, nothing strips it. */
const requestsRawText = (ts: Ts, node: Node | undefined): boolean => {
  if (!node || !ts.isObjectLiteralExpression(node)) return false;
  for (const property of node.properties) {
    if (!ts.isPropertyAssignment(property)) continue;
    const name = ts.isIdentifier(property.name) ? property.name.text : ts.isStringLiteralLike(property.name) ? property.name.text : '';
    if (name !== 'as' && name !== 'query') continue;
    const value = property.initializer;
    if (ts.isStringLiteralLike(value) && /\b(?:raw|url)\b/.test(value.text)) return true;
  }
  return false;
};

/** Every file a build-time import construct in `code` denotes. */
export const expandBuildTimeImports = (ts: Ts, file: string, code: string, projectRoot: string): string[] => {
  const kind = /\.[cm]?tsx?$/.test(file) || /\.jsx$/.test(file) ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, kind);
  const patterns: { body: string; from: string; negative: boolean }[] = [];

  /**
   * A glob argument is a module map even without a wildcard (`glob('./a.tsx')`
   * bundles that one file), while a dynamic import needs a static directory
   * prefix or Vite cannot bundle it at all - expanding such a call would analyse
   * files that never reach the bundle.
   */
  const addPattern = (
    written: string | undefined,
    origin: string,
    opts: { requireBase: boolean; negative?: boolean; exact?: boolean },
  ): void => {
    if (!written) return;
    const { body, rooted } = normalize(written);
    const from = rooted ? projectRoot : origin;
    if (!body.includes('*')) {
      if (!opts.exact) return;
      const candidate = resolve(from, body);
      if (!existsSync(candidate)) return;
      (opts.negative ? excluded : exactMatches).add(candidate);
      return;
    }
    if (opts.requireBase && !staticBase(body)) return;
    patterns.push({ body, from, negative: opts.negative ?? false });
  };

  const exactMatches = new Set<string>();
  const excluded = new Set<string>();

  const visit = (node: Node): void => {
    if (ts.isCallExpression(node) && !node.questionDotToken) {
      const callee = node.expression;
      // import.meta.glob(<pattern | pattern[]>, options?)
      if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'glob' && isImportMeta(ts, callee.expression)) {
        const options = node.arguments[1];
        if (!requestsRawText(ts, options)) {
          const spec = node.arguments[0];
          const negative = (text: string | undefined): boolean => typeof text === 'string' && text.startsWith('!');
          if (spec && ts.isArrayLiteralExpression(spec)) {
            for (const element of spec.elements) {
              const text = patternOf(ts, element);
              addPattern(text, dirname(file), { requireBase: false, negative: negative(text), exact: true });
            }
          } else if (spec) {
            const text = patternOf(ts, spec);
            addPattern(text, dirname(file), { requireBase: false, negative: negative(text), exact: true });
          }
        }
      }
      // import(<template or concatenation with a static prefix>)
      if (callee.kind === ts.SyntaxKind.ImportKeyword) {
        const spec = node.arguments[0];
        if (spec) addPattern(patternOf(ts, spec), dirname(file), { requireBase: true });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);

  const matched = new Set<string>(exactMatches);
  for (const { body, from, negative } of patterns) {
    const base = resolve(from, staticBase(body) || '.');
    const candidates: string[] = [];
    walk(base, 0, candidates);
    const matcher = globToRegExp(body);
    for (const candidate of candidates) {
      const rel = relative(from, candidate).split(sep).join('/');
      if (!matcher.test(rel)) continue;
      (negative ? excluded : matched).add(resolve(candidate));
    }
  }
  for (const file of excluded) matched.delete(file);
  return [...matched].filter((candidate) => existsSync(candidate)).sort();
};
