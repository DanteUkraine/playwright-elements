/**
 * Vite adapter for @playwright-elements/testids (node-only entry point).
 *
 * `testIdsPlugin({ strip: 'strict' })` removes test-ID code from production
 * bundles at the AST level, BEFORE JSX lowering (`enforce: 'pre'`):
 * supported `testIdProps` JSX spreads, `testIdValue` bindings, `defineTestId`
 * / `defineTestIdScope` declarations, and the imports left unused by that.
 * Everything else (onClick, key, ref, ARIA, other spreads, their order) is
 * preserved.
 *
 * Strict contract:
 * - A raw `data-testid` (or configured) attribute, a stamp with a mismatched
 *   attribute, a test ID used in business logic, or an expression with an
 *   unproven side effect FAILS the build with file:line:col diagnostics.
 * - Flag priority matches the runtime emitter: PE_TESTIDS=on keeps the
 *   attributes even in a production build (E2E lane); PE_TESTIDS=off strips
 *   even in dev; otherwise stripping applies to `vite build` only.
 * - Source maps never return removed text: sourcesContent is sanitized in
 *   generateBundle.
 *
 * The whole project is analyzed once (checker-grade symbol resolution, so
 * aliases, namespace imports and re-export chains are recognized, and a
 * shadowed local helper is not). The plugin is typed structurally so this
 * package stays zero-dependency; it is assignable to Vite's `Plugin` type in
 * the consumer project.
 *
 * @packageDocumentation
 */

import { Buffer } from 'node:buffer';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative } from 'node:path';
import process from 'node:process';
import { makeHelperResolver, unwrapped } from '../cli/resolve';
import { GENERATOR_HEADER } from '../cli/model';
import { loadTypescript, type Ts } from '../cli/tsload';
import { danglingDiagnostic, findDanglingReferences } from './dangling';
import { expandBuildTimeImports } from './expand';
import { pathKey } from './paths';
import { testIdPathToValue } from '../builder';
import { callArgIndexes, createMutationTracker, KEYED_MUTATOR_CALLS, makeCalleeResolver, makeCallArgsResolver, makePurityProver, MUTATOR_CALLS, readSymbol, returnedExpressions, type MutationFilter } from './purity';
import { makeCanonical } from './symbols';

/** Options for {@link testIdsPlugin}. */
export interface TestIdsPluginOptions {
  /**
   * `strip: 'strict'` removes all supported test-ID code and metadata in
   * build mode and fails on anything it cannot be proven safe to remove.
   */
  readonly strip?: 'strict';
  /** Test ID attribute to police (default `data-testid`). */
  readonly attribute?: string;
  /**
   * `verify: 'artifacts'` (default in `strip: 'strict'`) scans the emitted chunks
   * for test IDs the analysis planned to remove and fails the build with
   * `RETAINED_TEST_ID` when one survives. `'off'` skips the scan - use it only
   * when a literal collision with your own data cannot be renamed.
   */
  readonly verify?: 'artifacts' | 'off';
}

interface ViteConfigLike {
  root: string;
  command: 'build' | 'serve';
  publicDir?: string | false;
  build?: {
    sourcemap?: boolean | string;
    copyPublicDir?: boolean;
    lib?: { entry?: unknown };
    rollupOptions?: { input?: unknown };
  };
}

interface HookContext {
  error(error: string | { message: string }): never;
  getModuleIds?(): Iterable<string>;
}

interface TransformResult {
  code: string;
  map: null;
}

export interface TestIdsVitePlugin {
  readonly name: string;
  readonly enforce: 'pre';
  apply(config: ViteConfigLike, env: { command: 'build' | 'serve' }): boolean;
  configResolved(config: ViteConfigLike): void;
  transformIndexHtml(html: string): string;
  buildStart(this: HookContext): Promise<void>;
  transform(this: HookContext, code: string, id: string): Promise<TransformResult | null>;
  buildEnd(this: HookContext): void;
  generateBundle: {
    readonly order: 'post';
    handler(this: HookContext, options: unknown, bundle: Record<string, unknown>): void;
  };
  writeBundle(this: HookContext, options: { dir?: string }, bundle: Record<string, unknown>): void;
  closeBundle(this: HookContext): void;
}

const ATTRIBUTE_RE = /^data-[a-z][a-z0-9_-]*$/;
const SOURCE_RE = /\.[cm]?[jt]sx?$/;

interface Edit {
  start: number;
  end: number;
  /** Replacement text; omitted means "delete the range". */
  replacement?: string;
}

interface PluginError {
  file: string;
  pos: number;
  message: string;
  /** Pre-computed `file:line:col` when the position belongs to rewritten code. */
  loc?: string;
}

interface FileResult {
  code: string | null;
  errors: PluginError[];
}

/**
 * Creates the Vite plugin.
 *
 * @example
 * ```ts
 * import { defineConfig } from 'vite';
 * import react from '@vitejs/plugin-react';
 * import { testIdsPlugin } from '@playwright-elements/testids/vite';
 *
 * export default defineConfig({
 *   plugins: [testIdsPlugin({ strip: 'strict' }), react()],
 * });
 * ```
 */
interface MapLike {
  sourcesContent?: (string | null)[];
  names?: string[];
  mappings?: string;
}

const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Decodes one Base64-VLQ segment into its signed fields. */
const decodeVlq = (segment: string): number[] => {
  const values: number[] = [];
  let index = 0;
  while (index < segment.length) {
    let result = 0;
    let shift = 0;
    let digit: number;
    do {
      digit = BASE64.indexOf(segment[index++] ?? '');
      if (digit < 0) throw new Error('invalid VLQ digit');
      result += (digit & 31) << shift;
      shift += 5;
    } while (digit & 32);
    values.push(result & 1 ? -(result >>> 1) : result >>> 1);
  }
  return values;
};

/** Encodes signed fields back into one Base64-VLQ segment. */
const encodeVlq = (values: readonly number[]): string => {
  let out = '';
  for (const value of values) {
    let vlq = value < 0 ? (-value << 1) | 1 : value << 1;
    do {
      let digit = vlq & 31;
      vlq >>>= 5;
      if (vlq > 0) digit |= 32;
      out += BASE64[digit];
    } while (vlq > 0);
  }
  return out;
};

/**
 * Drops the name index from every segment of `mappings`. The fields before it are
 * deltas of source, line and column, and the name index only affects the next
 * name index - which no longer exists - so the rest of the map stays decodable.
 * Returns undefined when the mappings cannot be parsed.
 */
const stripNameIndices = (mappings: string): string | undefined => {
  try {
    return mappings
      .split(';')
      .map((line) =>
        line
          .split(',')
          .filter((segment) => segment.length > 0)
          .map((segment) => {
            const fields = decodeVlq(segment);
            return encodeVlq(fields.length >= 5 ? fields.slice(0, 4) : fields);
          })
          .join(','),
      )
      .join(';');
  } catch {
    return undefined;
  }
};

/** Nulls removed source text and identifier names. Returns true when it changed anything. */
const applyMapSanitizing = (map: MapLike): boolean => {
  let changed = false;
  if (Array.isArray(map.sourcesContent) && map.sourcesContent.some((content) => content !== null)) {
    map.sourcesContent = map.sourcesContent.map(() => null);
    changed = true;
  }
  if (Array.isArray(map.names) && map.names.length > 0) {
    // Segment indices point into this table: emptying `names` alone leaves a map
    // that decoders reject (`names: []` next to 5-field segments). Rewrite the
    // mappings first, and fall back to an empty map rather than an invalid one.
    if (typeof map.mappings === 'string') {
      map.mappings = stripNameIndices(map.mappings) ?? '';
    }
    map.names = [];
    changed = true;
  }
  return changed;
};

/**
 * Rewrites every inline `sourceMappingURL` payload in `code`. An inline map
 * hides the removed source text in base64, where no artifact scan can see it,
 * and it is embedded in the script itself - so it has to be decoded, cleaned
 * and re-encoded.
 */
export const sanitizeInlineMaps = (code: string): string =>
  code.replace(
    /sourceMappingURL=data:application\/json;(charset=utf-8;)?base64,([A-Za-z0-9+/=]+)/g,
    (whole, charset: string | undefined, payload: string) => {
      let map: MapLike;
      try {
        map = JSON.parse(Buffer.from(payload, 'base64').toString('utf8')) as MapLike;
      } catch {
        return whole;
      }
      if (!applyMapSanitizing(map)) return whole;
      const encoded = Buffer.from(JSON.stringify(map), 'utf8').toString('base64');
      return `sourceMappingURL=data:application/json;${charset ?? ''}base64,${encoded}`;
    },
  );

/**
 * Decodes the character references a browser decodes in an attribute name or
 * value: numeric (`&#46;`, `&#x2E;`) and the common named ones. A `src` written
 * as `/extra/side&#46;ts` loads `/extra/side.ts`, so the entry scan has to read
 * the decoded value, and an attribute name spelled `data-test&#105;d` is still
 * the policed attribute once decoded.
 */
const HTML_NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
};

const decodeHtmlEntities = (text: string): string =>
  text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g, (whole, ref: string) => {
    if (ref[0] === '#') {
      const code = ref[1] === 'x' || ref[1] === 'X' ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return HTML_NAMED_ENTITIES[ref.toLowerCase()] ?? whole;
  });

/**
 * The attribute written in HTML, with the offset of its name.
 *
 * HTML attribute names are ASCII case-insensitive, and a comment or element text
 * can spell the name without carrying an attribute. A substring search gets both
 * wrong: it misses `DATA-TESTID` in the entry (Chromium still reports
 * `data-testid`) and it refuses `<!-- For test IDs, data-testid is assigned by
 * JSX. -->`, a comment with no attribute in it. The scan walks tags, skips
 * comments, declarations and text, and compares names case-insensitively. It
 * follows the parser's namespaces too: inside `<svg>`/`<math>` no element is
 * raw text, and a raw-text element ends only at its own full end-tag name.
 */
const findHtmlAttribute = (html: string, name: string): { index: number; spelling: string } | undefined => {
  const wanted = name.toLowerCase();
  /**
   * Elements whose content the HTML parser reads as text: markup inside them is a
   * sample, not a tree. `<textarea><div data-testid="x"></textarea>` renders a
   * string, so refusing it refused valid HTML.
   */
  // `<noscript>` is NOT raw text here: with scripting disabled the browser
  // parses its content as markup and the attributes become real DOM, so a
  // strict build scans it.
  const rawText = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes', 'plaintext']);
  /** Roots of foreign content, and the SVG elements where HTML parsing resumes. */
  const foreignRoots = new Set(['svg', 'math']);
  const integrationPoints = new Set(['foreignobject', 'desc', 'title']);
  const isSpace = (char: string): boolean => char === ' ' || char === '\t' || char === '\n' || char === '\r' || char === '\f';
  /**
   * Open elements that changed the parsing mode: `{ name, foreign }`. The top
   * frame decides whether raw-text rules apply - an integration point inside
   * SVG (`<svg><title>…`) parses its content with HTML rules again.
   */
  const modeStack: { name: string; foreign: boolean }[] = [];
  const inForeign = (): boolean => modeStack.length > 0 && modeStack[modeStack.length - 1].foreign;
  let cursor = 0;
  while (cursor < html.length) {
    const open = html.indexOf('<', cursor);
    if (open === -1) return undefined;
    if (html.startsWith('<!--', open)) {
      const end = html.indexOf('-->', open + 4);
      if (end === -1) return undefined;
      cursor = end + 3;
      continue;
    }
    if (html.startsWith('</', open)) {
      // A closing tag ends the innermost open mode element with the same name.
      let index = open + 2;
      const nameStart = index;
      while (index < html.length && !isSpace(html[index]) && html[index] !== '/' && html[index] !== '>') index++;
      const closing = html.slice(nameStart, index).toLowerCase();
      const end = html.indexOf('>', index);
      if (end === -1) return undefined;
      cursor = end + 1;
      if (modeStack.length && modeStack[modeStack.length - 1].name === closing) modeStack.pop();
      continue;
    }
    if (html.startsWith('<!', open) || html.startsWith('<?', open)) {
      const end = html.indexOf('>', open);
      if (end === -1) return undefined;
      cursor = end + 1;
      continue;
    }
    // The tag name, then attributes: a name is only a name in the name position,
    // and a quoted value is skipped whole - `title="data-testid is reserved"`
    // spells the attribute without writing one.
    let index = open + 1;
    const nameStart = index;
    while (index < html.length && !isSpace(html[index]) && html[index] !== '/' && html[index] !== '>') index++;
    const tagName = html.slice(nameStart, index).toLowerCase();
    let selfClosing = false;
    while (index < html.length) {
      while (index < html.length && isSpace(html[index])) index++;
      if (html[index] === '>') {
        selfClosing = html[index - 1] === '/';
        index++;
        break;
      }
      if (html[index] === '/') {
        index++;
        continue;
      }
      const attributeStart = index;
      while (index < html.length && !isSpace(html[index]) && html[index] !== '=' && html[index] !== '/' && html[index] !== '>') {
        index++;
      }
      const spelling = html.slice(attributeStart, index);
      // The browser decodes character references before comparing names.
      if (spelling && decodeHtmlEntities(spelling).toLowerCase() === wanted) return { index: attributeStart, spelling };
      while (index < html.length && isSpace(html[index])) index++;
      if (html[index] !== '=') continue;
      index++;
      while (index < html.length && isSpace(html[index])) index++;
      const quote = html[index];
      if (quote === '"' || quote === "'") {
        index++;
        while (index < html.length && html[index] !== quote) index++;
        index++;
      } else {
        while (index < html.length && !isSpace(html[index]) && html[index] !== '>') index++;
      }
    }
    cursor = index;
    // The mode this tag appeared in decides its own rules: an SVG `<title>` is
    // not the HTML raw-text element, but its content parses with HTML rules.
    const wasForeign = inForeign();
    if (!selfClosing) {
      if (!wasForeign && foreignRoots.has(tagName)) modeStack.push({ name: tagName, foreign: true });
      else if (wasForeign && integrationPoints.has(tagName)) modeStack.push({ name: tagName, foreign: false });
    }
    if (rawText.has(tagName) && !wasForeign) {
      // `<plaintext>` never closes: the rest of the document is text, exactly
      // like the browser's parser treats it.
      if (tagName === 'plaintext') return undefined;
      // The text ends at the matching end tag only: `</textarea` must be followed
      // by whitespace, `/` or `>` - `</textarea-example>` is a different element
      // and leaves the text mode open, exactly like the browser's parser. The
      // search runs on the ORIGINAL text with a case-insensitive pattern:
      // lowercasing the whole document shifts offsets (U+0130 İ lowercases to
      // two code units) and misaligned every position after it.
      const closeRe = new RegExp(`</${tagName}(?=$|[\\s/>])`, 'gi');
      closeRe.lastIndex = cursor;
      const close = closeRe.exec(html);
      if (!close) return undefined;
      cursor = close.index;
    }
  }
  return undefined;
};

export const testIdsPlugin = (options: TestIdsPluginOptions = {}): TestIdsVitePlugin => {
  const attribute = options.attribute ?? 'data-testid';
  if (!ATTRIBUTE_RE.test(attribute)) {
    throw new Error(`[playwright-elements/testids] invalid test ID attribute: ${attribute}`);
  }
  const strict = options.strip === 'strict';
  const verifyArtifacts = (options.verify ?? 'artifacts') === 'artifacts';

  let root = process.cwd();
  let results = new Map<string, FileResult>();
  let resolvedConfig: ViteConfigLike | undefined;
  let analyzedFiles = new Set<string>();
  let analyzedText = new Map<string, string>();
  /**
   * The bundle object our `generateBundle` saw. Every plugin's `generateBundle`
   * hook — ours and a later `order: 'post'` one — receives the SAME mutable
   * object, so `closeBundle` (which always runs, also with `build.write:
   * false`) re-scans the final in-memory state and a late edit cannot slip past.
   */
  /**
   * Every bundle object a `generateBundle` hook handed over, one PER rollup
   * output: with several `rollupOptions.output` entries the hook runs once per
   * output, and the final `closeBundle` re-scan has to check them ALL — keeping
   * only the last would miss a late mutation in an earlier output.
   */
  const lastBundles = new Set<Record<string, unknown>>();
  /** Test IDs the analysis planned to remove: value/prefix -> declaration site. */
  let scanTokens = new Map<string, { kind: 'exact' | 'prefix'; at: string }>();
  /**
   * Tokens that are also ordinary application data, so a literal in the artifact
   * proves nothing: `className="app-root"` beside a test ID `app.root` is a CSS
   * class. The attribute-name scan still refuses a real residue.
   */
  let businessTokens = new Set<string>();

  /** Vite's `resolve.alias` as rules, in config order (array or record form). */
  const aliasRulesOf = (config: ViteConfigLike | undefined): { find: string | RegExp; replacement: string }[] => {
    const alias = (config as { resolve?: { alias?: unknown } } | undefined)?.resolve?.alias;
    if (!alias) return [];
    if (Array.isArray(alias)) {
      return alias
        .filter(
          (entry): entry is { find: string | RegExp; replacement: string } =>
            !!entry && typeof entry === 'object' && 'find' in entry && 'replacement' in entry,
        )
        .map((entry) => ({ find: entry.find, replacement: String(entry.replacement) }));
    }
    return Object.entries(alias as Record<string, unknown>).map(([find, replacement]) => ({ find, replacement: String(replacement) }));
  };

  /**
   * Applies Vite's `resolve.alias` to a specifier with Vite's matching rules: a
   * string `find` matches the id itself or a `find/…` prefix, a RegExp replaces.
   */
  const applyAlias = (specifier: string, config: ViteConfigLike | undefined): string | undefined => {
    for (const rule of aliasRulesOf(config)) {
      if (typeof rule.find === 'string') {
        if (specifier === rule.find || specifier.startsWith(`${rule.find}/`)) {
          return rule.replacement + specifier.slice(rule.find.length);
        }
      } else if (rule.find.test(specifier)) {
        return specifier.replace(rule.find, rule.replacement);
      }
    }
    return undefined;
  };

  /** Vite queries whose payload ships verbatim instead of being transformed. */
  const SPECIAL_QUERY_RE = /[?&](?:raw|inline|url|worker|sharedworker)\b/i;
  const PROBE_EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts', '.mjs', '.cjs'];
  const PROBE_INDEX_SUFFIXES = ['/index.ts', '/index.tsx', '/index.js', '/index.jsx'];

  /**
   * Resolves one static specifier to the file Vite loads for it, the way Vite
   * resolves it: `resolve.alias` first, then a root-relative path against the
   * Vite root (with extension probing), then the project's own TS resolution
   * against the importing file. A plain query or hash (`?v=1`) is cache
   * busting, not part of the path; Vite's special queries (`?raw`, `?inline`,
   * `?url`, …) load the source verbatim, so the file stays OUT of the analysed
   * graph and `buildEnd` reports it as UNANALYZED_MODULE.
   */
  const resolveSpecifierToFile = (
    ts: Ts,
    specifier: string,
    containingFile: string,
    options: import('typescript').CompilerOptions,
    viteRoot: string,
    config: ViteConfigLike | undefined,
  ): string | undefined => {
    if (SPECIAL_QUERY_RE.test(specifier)) return undefined;
    const bare = specifier.replace(/[?#].*$/, '');
    if (!bare) return undefined;
    const aliased = applyAlias(bare, config);
    if (aliased) {
      const target = isAbsolute(aliased) ? aliased : pathKey(viteRoot, aliased);
      for (const candidate of [target, ...PROBE_EXTENSIONS.map((ext) => target + ext), ...PROBE_INDEX_SUFFIXES.map((suffix) => target + suffix)]) {
        if (SOURCE_RE.test(candidate) && existsSync(candidate)) return pathKey(candidate);
      }
    }
    if (bare.startsWith('/')) {
      const target = pathKey(viteRoot, bare.replace(/^\//, ''));
      for (const candidate of [target, ...PROBE_EXTENSIONS.map((ext) => target + ext), ...PROBE_INDEX_SUFFIXES.map((suffix) => target + suffix)]) {
        if (SOURCE_RE.test(candidate) && existsSync(candidate)) return pathKey(candidate);
      }
      return undefined;
    }
    const resolved = ts.resolveModuleName(bare, containingFile, options, ts.sys).resolvedModule?.resolvedFileName;
    if (resolved && !resolved.includes('node_modules')) return pathKey(resolved);
    return undefined;
  };

  /** Every entry path a build can start from. */
  const inputPaths = (input: unknown): string[] => {
    if (typeof input === 'string') return [input];
    if (Array.isArray(input)) return input.filter((entry): entry is string => typeof entry === 'string');
    if (input && typeof input === 'object') return Object.values(input as Record<string, unknown>).filter((entry): entry is string => typeof entry === 'string');
    return [];
  };

  /**
   * The `src` of every module script in an HTML file: `<script type="module"
   * src=...>` with the tag and attribute names in any case and the value quoted
   * or not (`<SCRIPT SRC=/src/main.tsx>` is legal HTML). External URLs are
   * skipped; absolute paths resolve against the Vite root.
   *
   * The scan reads HTML as HTML: a comment is not markup (a commented-out
   * `<script>` never loads), and the tag's attributes are parsed as name/value
   * pairs, so text inside a quoted value — `data-note='src="/src/unused.tsx"'`
   * — is a value, not a `src` attribute, and `data-src` names a file no page
   * bundles.
   */
  /**
   * Elements whose content the HTML parser reads as TEXT: markup inside them is
   * a sample, not a tree. `<textarea><script type="module" src="…"></script></textarea>`
   * renders a string — the script never loads, so its file is not an entry.
   * `<noscript>` is deliberately NOT here: with scripting disabled the browser
   * parses its content as markup (the attribute scan agrees).
   */
  const HTML_RAW_TEXT = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes', 'plaintext']);

  /** The `>` that closes the tag starting at `open`, honoring quoted values (`title="a>b"`). */
  const tagEnd = (text: string, open: number): number => {
    let quote = '';
    for (let index = open + 1; index < text.length; index++) {
      const char = text[index];
      if (quote) {
        if (char === quote) quote = '';
        continue;
      }
      if (char === '"' || char === "'") {
        quote = char;
        continue;
      }
      if (char === '>') return index;
    }
    return text.length;
  };

  /** The lowercased tag name of the tag starting at `open`. */
  const tagNameAt = (text: string, open: number): string => {
    let index = open + 1;
    const start = index;
    while (index < text.length && !/[\s/>]/.test(text[index])) index++;
    return text.slice(start, index).toLowerCase();
  };

  /** The attributes of the tag spanning [open, end]: name -> value (first wins), names lowercased. */
  const tagAttrs = (text: string, open: number, end: number): Map<string, string> => {
    const attrs = new Map<string, string>();
    const inner = text.slice(open + 1, end).replace(/^[a-zA-Z][^\s/>]*/, '');
    for (const match of inner.matchAll(/([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
      const name = decodeHtmlEntities(match[1]).toLowerCase();
      if (!attrs.has(name)) attrs.set(name, decodeHtmlEntities(match[2] ?? match[3] ?? match[4] ?? ''));
    }
    return attrs;
  };

  /**
   * The span of a raw-text element's content: `bodyEnd` is where the matching
   * `</name` (terminated by space, `/` or `>`) starts, `next` is just past that
   * close tag. `<plaintext>` never closes.
   */
  const rawTextSpan = (text: string, name: string, from: number): { bodyEnd: number; next: number } => {
    if (name === 'plaintext') return { bodyEnd: text.length, next: text.length };
    const re = new RegExp(`</${name}(?=[\\s/>]|$)`, 'gi');
    re.lastIndex = from;
    const match = re.exec(text);
    if (!match) return { bodyEnd: text.length, next: text.length };
    const end = tagEnd(text, match.index);
    return { bodyEnd: match.index, next: end >= text.length ? text.length : end + 1 };
  };

  interface HtmlScripts {
    /** The `src` of every module script in real markup. */
    readonly srcs: string[];
    /**
     * The bodies of inline module scripts (`<script type="module">…</script>`):
     * Vite bundles them as modules, so their imports join the graph. `start` is
     * the body's offset in the HTML text, for diagnostics with coordinates.
     */
    readonly inlineModules: readonly { body: string; start: number }[];
  }

  /**
   * The module scripts of an HTML file, read as HTML: a comment is not markup
   * (a commented-out `<script>` never loads), the content of the raw-text
   * elements is text (a `<script>` inside `<textarea>` is a sample, not a tag),
   * and the tag's attributes are parsed as name/value pairs, so text inside a
   * quoted value — `data-note='src="/src/unused.tsx"'` — is a value, not a
   * `src`. Tag and attribute names are any case and the value may be unquoted
   * (`<SCRIPT SRC=/src/main.tsx>` is legal HTML); external URLs are skipped.
   */
  const scanHtmlScripts = (text: string): HtmlScripts => {
    const srcs: string[] = [];
    const inlineModules: { body: string; start: number }[] = [];
    let cursor = 0;
    while (cursor < text.length) {
      const open = text.indexOf('<', cursor);
      if (open === -1) break;
      if (text.startsWith('<!--', open)) {
        const end = text.indexOf('-->', open + 4);
        cursor = end === -1 ? text.length : end + 3;
        continue;
      }
      if (text.startsWith('</', open) || text.startsWith('<!', open) || text.startsWith('<?', open)) {
        cursor = tagEnd(text, open) + 1;
        continue;
      }
      if (!/[a-zA-Z]/.test(text[open + 1] ?? '')) {
        cursor = open + 1;
        continue;
      }
      const name = tagNameAt(text, open);
      const end = tagEnd(text, open);
      const selfClosing = text[end - 1] === '/';
      if (name === 'script' && !selfClosing) {
        const attrs = tagAttrs(text, open, end);
        const typeValue = (attrs.get('type') ?? '').toLowerCase();
        // Only module scripts are bundled; a classic `text/javascript` script
        // is not part of the module graph.
        const isModule = !typeValue || typeValue === 'module';
        const span = rawTextSpan(text, 'script', end + 1);
        if (isModule) {
          const src = attrs.get('src') ?? '';
          if (src && !/^(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(src)) srcs.push(src);
          else if (!src) inlineModules.push({ body: text.slice(end + 1, span.bodyEnd), start: end + 1 });
        }
        cursor = span.next;
        continue;
      }
      if (HTML_RAW_TEXT.has(name) && !selfClosing) {
        cursor = rawTextSpan(text, name, end + 1).next;
        continue;
      }
      cursor = end + 1;
    }
    return { srcs, inlineModules };
  };

  interface CollectedEntries {
    readonly entries: string[];
    /** Every HTML input read, so its inline module scripts' imports can join the walk. */
    readonly htmlFiles: readonly { readonly path: string; readonly text: string }[];
  }

  /**
   * Entries of the Vite module graph: explicit rollup input, a library entry, or
   * the module scripts of EVERY HTML input (multi-page builds name them all in
   * `rollupOptions.input`; the default is index.html). These start the import
   * walk; the tsconfig only contributes compiler options and path aliases, so a
   * file no page imports is never analysed and a page module outside the
   * tsconfig include is still reached.
   */
  const collectEntries = (
    ts: Ts,
    config: ViteConfigLike | undefined,
    viteRoot: string,
    options: import('typescript').CompilerOptions,
  ): CollectedEntries => {
    const configured = [...inputPaths(config?.build?.rollupOptions?.input), ...inputPaths(config?.build?.lib?.entry)];
    const inputs = configured.length ? configured : ['index.html'];
    const entries: string[] = [];
    const htmlFiles: { path: string; text: string }[] = [];
    for (const input of inputs) {
      if (/\.html?$/i.test(input)) {
        const htmlPath = pathKey(viteRoot, input);
        if (!existsSync(htmlPath)) continue;
        const text = readFileSync(htmlPath, 'utf8');
        htmlFiles.push({ path: htmlPath, text });
        for (const src of scanHtmlScripts(text).srcs) {
          // The src resolves exactly like an import Vite makes for the page:
          // alias, root-relative against the Vite root, page-relative against
          // the page's own URL, with extension probing; a plain query (`?v=1`)
          // is stripped because Vite bundles the file itself.
          const file = resolveSpecifierToFile(ts, src, htmlPath, options, viteRoot, config);
          if (file) entries.push(file);
        }
      } else {
        entries.push(pathKey(viteRoot, input));
      }
    }
    return { entries, htmlFiles };
  };

  /**
   * The static imports of an inline module script, resolved against the page
   * that carries it: Vite bundles `<script type="module">import "/extra/side.ts"</script>`
   * as a module of the page, so those files belong to the graph even when
   * tsconfig `include` never mentions them.
   */
  const inlineModuleImports = (
    ts: Ts,
    htmlPath: string,
    body: string,
    options: import('typescript').CompilerOptions,
    viteRoot: string,
    config: ViteConfigLike | undefined,
  ): string[] => {
    const out: string[] = [];
    const pre = ts.preProcessFile(body, true, true);
    for (const imported of [...pre.importedFiles, ...pre.referencedFiles]) {
      const specifier = (imported as { fileName?: string }).fileName;
      if (!specifier) continue;
      // Each import resolves the way Vite resolves it for this page: alias,
      // root-relative against the Vite root, page-relative against the page,
      // a plain query stripped; `?raw`/`?inline`/… stay out of the graph.
      const file = resolveSpecifierToFile(ts, specifier, htmlPath, options, viteRoot, config);
      if (file) out.push(file);
    }
    return out;
  };

  /**
   * Syntactic import closure from the entries.
   *
   * This is the fix for the graph boundary: whatever Vite will build is what
   * gets analysed - including a module that tsconfig `include` never mentions -
   * and a file Vite never loads (a co-located test) is not analysed at all.
   * Resolution uses the project's own compiler options, so path aliases work.
   */
  const collectClosure = (
    ts: Ts,
    entries: readonly string[],
    options: import('typescript').CompilerOptions,
    viteRoot: string,
    config: ViteConfigLike | undefined,
  ): string[] => {
    const seen = new Set<string>();
    const queue = [...entries];
    const limit = 5000;
    while (queue.length && seen.size < limit) {
      const file = pathKey(queue.shift() as string);
      if (seen.has(file) || !SOURCE_RE.test(file) || /\.d\.[cm]?ts$/.test(file) || file.includes('node_modules')) continue;
      if (!existsSync(file)) continue;
      seen.add(file);
      let text: string;
      try {
        text = readFileSync(file, 'utf8');
      } catch {
        // Unreadable: drop it from the analysed set so buildEnd reports it by
        // name instead of the walk failing with a bare fs error.
        seen.delete(file);
        continue;
      }
      // Vite expands globs and static-prefix template imports into real modules
      // before bundling, so the walk has to include what they denote: those
      // files are in the bundle whether or not a specifier names them.
      for (const expanded of expandBuildTimeImports(ts, file, text, viteRoot)) queue.push(expanded);
      const pre = ts.preProcessFile(text, true, true);
      for (const imported of [...pre.importedFiles, ...pre.referencedFiles, ...pre.libReferenceDirectives]) {
        const specifier = (imported as { fileName?: string }).fileName;
        if (!specifier) continue;
        // Resolved like Vite resolves it: alias, root-relative, relative, with
        // a plain query stripped; special queries (`?raw` & co) stay out.
        const resolved = resolveSpecifierToFile(ts, specifier, file, options, viteRoot, config);
        if (resolved) queue.push(resolved);
      }
    }
    return [...seen];
  };

  const analyzeAll = async (viteRoot: string): Promise<void> => {
    const ts: Ts = await loadTypescript();
    root = viteRoot;
    const tsconfig = ts.findConfigFile(viteRoot, ts.sys.fileExists, 'tsconfig.json');
    let compilerOptions: import('typescript').CompilerOptions = {
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      jsx: ts.JsxEmit.Preserve,
      allowJs: true,
      skipLibCheck: true,
    };
    let configFiles: string[] = [];
    if (tsconfig) {
      const read = ts.readConfigFile(tsconfig, ts.sys.readFile);
      if (!read.error) {
        const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, viteRoot);
        configFiles = parsed.fileNames;
        // A solution-style root config carries options and references only; its
        // referenced projects supply the compiler settings the analysis needs.
        for (const reference of parsed.projectReferences ?? []) {
          const referenced = ts.readConfigFile(reference.path, ts.sys.readFile);
          if (referenced.error) continue;
          const referencedParsed = ts.parseJsonConfigFileContent(
            referenced.config,
            ts.sys,
            dirname(reference.path),
          );
          compilerOptions = { ...compilerOptions, ...referencedParsed.options };
        }
        compilerOptions = { ...compilerOptions, ...parsed.options };
      }
    }

    const collected = collectEntries(ts, resolvedConfig, viteRoot, compilerOptions);
    const entries = [...collected.entries];
    // Inline module scripts of an HTML input are bundled by Vite as modules of
    // that page; their static imports join the entry set, so a module reached
    // only through one (even outside tsconfig include) is analysed, not
    // reported as UNANALYZED_MODULE.
    const inlineScripts: { html: (typeof collected.htmlFiles)[number]; inline: { body: string; start: number } }[] = [];
    for (const html of collected.htmlFiles) {
      for (const inline of scanHtmlScripts(html.text).inlineModules) {
        inlineScripts.push({ html, inline });
        entries.push(...inlineModuleImports(ts, html.path, inline.body, compilerOptions, viteRoot, resolvedConfig));
      }
    }
    const entryFiles = new Set(entries.map((entry) => pathKey(entry)));
    let files = collectClosure(ts, entries, compilerOptions, viteRoot, resolvedConfig);
    if (files.length === 0) {
      // No entry found: fall back to the project's own sources, never to test
      // files, so a co-located test cannot block a production build.
      const candidates = configFiles.length
        ? configFiles
        : ts.sys.readDirectory(viteRoot, ['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts', '.mjs', '.cjs'], ['node_modules', 'dist', 'build', 'coverage'], ['**/*']);
      files = candidates
        .map((file) => pathKey(file))
        .filter((file) => SOURCE_RE.test(file) && !/\.d\.[cm]?ts$/.test(file) && !file.includes('node_modules') && !/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file));
    }

    analyzedFiles = new Set(files);
    analyzedText = new Map(files.map((file) => [file, readFileSync(file, 'utf8')]));

    const program = ts.createProgram({ rootNames: files, options: compilerOptions });
    const checker = program.getTypeChecker();
    const resolveHelper = makeHelperResolver(ts, checker);
    const canonical = makeCanonical(ts, checker);
    const fileSet = new Set(files);
    const sources = new Map<string, import('typescript').SourceFile>();
    for (const f of files) {
      const sf = program.getSourceFile(f);
      if (sf) sources.set(f, sf);
    }

    // Per-file collected state.
    const editsByFile = new Map<string, Edit[]>();
    const consumedByFile = new Map<string, [number, number][]>();
    const errors: PluginError[] = [];
    // An inline module script runs as a page module, and when it writes HTML —
    // a string literal holding a tag — the attribute inside that string reaches
    // the production DOM verbatim. The JS artifact scan reads chunks, but the
    // coordinate belongs to index.html, so the literals of every inline module
    // are scanned here, as HTML.
    if (strict && verifyArtifacts) {
      for (const { html, inline } of inlineScripts) {
        const rel = relative(root, html.path).split('\\').join('/');
        const inlineSource = ts.createSourceFile(`${rel}#inline`, inline.body, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
        const scanLiterals = (node: import('typescript').Node): void => {
          if (
            ts.isStringLiteral(node) ||
            ts.isNoSubstitutionTemplateLiteral(node) ||
            ts.isTemplateHead(node) ||
            ts.isTemplateMiddle(node) ||
            ts.isTemplateTail(node)
          ) {
            const found = findHtmlAttribute(node.text, attribute);
            if (found) {
              const pos = inline.start + node.getStart(inlineSource) + 1 + found.index;
              const before = html.text.slice(0, pos);
              const line = before.split('\n').length;
              const column = pos - before.lastIndexOf('\n');
              errors.push({
                file: html.path,
                pos,
                loc: `${rel}:${line}:${column}`,
                message: `RETAINED_ATTRIBUTE: "${found.spelling}" is written into HTML by an inline module script of the HTML entry, and a strict build serves no test attributes; remove it there, or set it from a stamp that the build strips`,
              });
            }
          }
          ts.forEachChild(node, scanLiterals);
        };
        scanLiterals(inlineSource);
      }
    }
    const removedSymbols = new Set<import('typescript').Symbol>();
    const removedDeclRangesByFile = new Map<string, [number, number][]>();
    /** Declarators that leave, grouped by statement: the edit needs the whole list. */
    const declaratorsToRemove = new Map<string, Map<import('typescript').VariableStatement, Set<import('typescript').VariableDeclaration>>>();
    const edits = (file: string): Edit[] => {
      let list = editsByFile.get(file);
      if (!list) editsByFile.set(file, (list = []));
      return list;
    };
    const consumed = (file: string): [number, number][] => {
      let list = consumedByFile.get(file);
      if (!list) consumedByFile.set(file, (list = []));
      return list;
    };
    const removedRanges = (file: string): [number, number][] => {
      let list = removedDeclRangesByFile.get(file);
      if (!list) removedDeclRangesByFile.set(file, (list = []));
      return list;
    };
    const inRanges = (ranges: readonly [number, number][], pos: number): boolean => ranges.some(([s, e]) => pos >= s && pos <= e);

    /**
     * The range that removes one element of a comma-separated list, taking
     * exactly one separator with it: the comma that follows the element, or -
     * for the last element - the comma that precedes it.
     *
     * Removing just the element leaves `import { , factory }` or an empty
     * `const`, which is a syntax error the build reports as a parse failure of
     * the project's own file. Comments and line breaks between the element and
     * its comma travel with the element that leaves, so a comment about the
     * removed name cannot end up describing its neighbour.
     */
    const listElementRange = (
      source: import('typescript').SourceFile,
      elements: readonly import('typescript').Node[],
      index: number,
    ): [number, number] => {
      const element = elements[index];
      const text = source.text;
      const start = element.getStart(source);
      const end = element.getEnd();
      if (index < elements.length - 1) {
        const next = elements[index + 1].getStart(source);
        const comma = text.indexOf(',', end);
        return [start, comma !== -1 && comma < next ? comma + 1 : next];
      }
      const previous = elements[index - 1].getEnd();
      const comma = text.lastIndexOf(',', start);
      return [comma >= previous ? comma : start, end];
    };

    /**
     * Book a declarator for removal. Both passes that can empty a statement -
     * the `defineTestId` declarations and the stamp-only consts - write here,
     * because the edit is a property of the comma-separated list, not of one
     * declarator: `const first = retryId('first'), second = retryId('second')`
     * lost both and shipped `const` glued to the next statement when each pass
     * removed its own half and neither saw an empty list.
     */
    const pendingDeclarator = (
      file: string,
      statement: import('typescript').VariableStatement,
      declaration: import('typescript').VariableDeclaration,
    ): void => {
      // The range is booked now, even though the edit waits for the list: a later
      // sweep classifies the reads inside this declarator as consumed, and the
      // registry it fed is only removed on the next sweep.
      const source = declaration.getSourceFile();
      removedRanges(file).push([declaration.getStart(source), declaration.getEnd()]);
      consumed(file).push([declaration.getStart(source), declaration.getEnd()]);
      let pending = declaratorsToRemove.get(file);
      if (!pending) declaratorsToRemove.set(file, (pending = new Map()));
      let set = pending.get(statement);
      if (!set) pending.set(statement, (set = new Set()));
      set.add(declaration);
    };

    /** One statement, one decision: the survivors keep a valid list, or the statement goes. */
    const applyDeclaratorRemovals = (): void => {
      for (const [file, statements] of declaratorsToRemove) {
        const source = sources.get(file);
        if (!source) continue;
        for (const [statement, removedDeclarators] of statements) {
          const declarations = [...statement.declarationList.declarations];
          if (removedDeclarators.size === declarations.length) {
            const start = statement.getStart(source);
            const end = statement.getEnd();
            removedRanges(file).push([start, end]);
            consumed(file).push([start, end]);
            edits(file).push({ start, end });
            continue;
          }
          for (const declaration of declarations) {
            if (!removedDeclarators.has(declaration)) continue;
            const [start, end] = listElementRange(source, declarations, declarations.indexOf(declaration));
            edits(file).push({ start, end });
          }
        }
      }
    };

    /**
     * True when an identifier ultimately resolves (alias hops + local const
     * chains, depth-capped) to a declaration inside a generated registry module
     * (recognized by the generator ownership header) — e.g. `ids` imported from
     * `registry.generated.ts`, or `const w = ids.weather`.
     */
    const rootIsGeneratedRegistry = (id: import('typescript').Identifier, depth = 0): boolean => {
      if (depth > 8) return false;
      let symbol = checker.getSymbolAtLocation(id);
      const seen = new Set<unknown>();
      for (let hop = 0; hop < 8 && symbol && !seen.has(symbol); hop++) {
        seen.add(symbol);
        for (const decl of symbol.declarations ?? []) {
          const file = decl.getSourceFile();
          if (ts.isVariableDeclaration(decl) && file.text.startsWith(GENERATOR_HEADER)) return true;
          if (ts.isVariableDeclaration(decl) && decl.initializer) {
            const init = unwrapped(ts, decl.initializer);
            if (ts.isIdentifier(init)) return rootIsGeneratedRegistry(init, depth + 1);
            if (ts.isPropertyAccessExpression(init) && !init.questionDotToken) {
              let root: import('typescript').Expression = init;
              while (ts.isPropertyAccessExpression(root) && !root.questionDotToken) root = root.expression;
              if (ts.isIdentifier(root)) return rootIsGeneratedRegistry(root as import('typescript').Identifier, depth + 1);
            }
            if (ts.isCallExpression(init)) {
              let callee: import('typescript').Expression = unwrapped(ts, init.expression);
              while (ts.isPropertyAccessExpression(callee) && !callee.questionDotToken) callee = callee.expression;
              if (ts.isIdentifier(callee)) return rootIsGeneratedRegistry(callee as import('typescript').Identifier, depth + 1);
            }
          }
        }
        if (symbol.flags & ts.SymbolFlags.Alias) {
          try {
            symbol = checker.getAliasedSymbol(symbol);
          } catch {
            return false;
          }
        } else break;
      }
      return false;
    };
    /** Same check for an arbitrary expression: `ids.weather.hero('w1')`, `keys.a.b(...)`. */
    const isGeneratedRegistryRoot = (expression: import('typescript').Expression): boolean => {
      const node = unwrapped(ts, expression);
      if (ts.isIdentifier(node)) return rootIsGeneratedRegistry(node);
      if (ts.isPropertyAccessExpression(node) && !node.questionDotToken) return isGeneratedRegistryRoot(node.expression);
      if (ts.isCallExpression(node) && !node.questionDotToken) return isGeneratedRegistryRoot(node.expression);
      return false;
    };
    const proveStampArgument = makePurityProver({
      ts,
      checker,
      unwrapped: (expression) => unwrapped(ts, expression),
      resolveHelper,
      canonical,
      isGeneratedRegistryRoot,
      // Declared below: the thunk keeps the reference lazy instead of hitting TDZ.
      isRegistryChain: (expression) => chainRootsAtHandwrittenRegistry(expression),
      propValues: (identifier, memberName) => propValues(identifier, memberName),
    });

    /**
     * What the program passes for a prop.
     *
     * `retryId(row.id)` in a child reads whatever the parent passed as `row`, so a
     * getter on an object built in the parent reaches the child's stamp through
     * props: the effect ran in the E2E lane and vanished from production. The
     * analysis knows the call sites - a component is rendered by JSX somewhere in
     * the graph - so the attribute named like the parameter (or a spread that may
     * carry it) is the value the read really sees.
     */
    const propCache = new Map<import('typescript').Symbol, Map<string, import('typescript').Expression[]>>();
    /** Components whose props are being resolved right now, so a cycle terminates. */
    const propInFlight = new Map<import('typescript').Symbol, Set<string>>();

    /**
     * The symbol a component is declared under.
     *
     * A JSX tag resolves to a function declaration or to the variable that holds
     * the component, so `const View = (…) => …` and `function View(…) {…}` share
     * their call sites. Reading only the function's own name saw neither form of
     * the arrow, so a getter passed to such a child was never followed.
     */
    const componentSymbol = (
      parameter: import('typescript').ParameterDeclaration,
    ): import('typescript').Symbol | undefined => {
      const owner = parameter.parent;
      const name = (owner as { name?: import('typescript').Node }).name;
      if (name && ts.isIdentifier(name)) return canonical(checker.getSymbolAtLocation(name));
      const holder = owner.parent;
      if (
        (ts.isArrowFunction(owner) || ts.isFunctionExpression(owner)) &&
        ts.isVariableDeclaration(holder) &&
        ts.isIdentifier(holder.name)
      ) {
        return canonical(checker.getSymbolAtLocation(holder.name));
      }
      return undefined;
    };

    const propValues = (
      identifier: import('typescript').Identifier,
      memberName: string | undefined,
    ): import('typescript').Expression[] => {
      const symbol = readSymbol(ts, checker, canonical, identifier);
      const declaration = symbol?.valueDeclaration;
      if (!declaration) return [];
      let parameter: import('typescript').ParameterDeclaration | undefined;
      let propName: string | undefined;
      if (ts.isParameter(declaration)) {
        parameter = declaration;
        // A plain `props` parameter reads `props.row`: the member names the prop.
        propName = ts.isIdentifier(declaration.name) ? memberName ?? declaration.name.text : undefined;
      } else if (ts.isBindingElement(declaration)) {
        // `function Child({ row })` names the prop at the binding; `{...rest}`
        // carries every other prop, so the member being read names it.
        const local = ts.isIdentifier(declaration.name) ? declaration.name.text : undefined;
        const named = declaration.propertyName;
        propName = declaration.dotDotDotToken
          ? memberName
          : named && (ts.isIdentifier(named) || ts.isStringLiteralLike(named))
            ? named.text
            : local;
        const owner = declaration.parent.parent;
        if (ts.isParameter(owner)) parameter = owner;
      }
      if (!parameter || !propName) return [];
      const ownerSymbol = componentSymbol(parameter);
      if (!ownerSymbol) return [];
      // Every property read in the project asks this question, so the call-site
      // scan is answered once per component and prop name.
      let byProp = propCache.get(ownerSymbol);
      if (!byProp) propCache.set(ownerSymbol, (byProp = new Map()));
      const cached = byProp.get(propName);
      if (cached) return cached;
      const inFlight = propInFlight.get(ownerSymbol) ?? new Set<string>();
      propInFlight.set(ownerSymbol, inFlight);
      if (inFlight.has(propName)) return [];
      inFlight.add(propName);
      const values: import('typescript').Expression[] = [];

      /**
       * A spread on the call site.
       *
       * `<View {...{ row }} />` passes the value of `row`, not the props object it
       * sits in, and `<View {...props} />` passes whatever the intermediate
       * component received under that name: both are followed by name instead of
       * being read as one opaque object. A literal that may hide the name behind
       * another spread or a computed key stays opaque, which keeps the read a
       * plain data read.
       */
      const pushSpread = (expression: import('typescript').Expression, depth = 0): void => {
        if (depth > 4) {
          values.push(expression);
          return;
        }
        const value = unwrapped(ts, expression);
        if (ts.isIdentifier(value)) {
          const target = canonical(checker.getSymbolAtLocation(value))?.valueDeclaration;
          if (target && (ts.isParameter(target) || ts.isBindingElement(target))) {
            // Another component forwards its props: ask it for the same name.
            const forwarded = propValues(value, propName);
            values.push(...(forwarded.length ? forwarded : [value]));
            return;
          }
          values.push(value);
          return;
        }
        if (ts.isObjectLiteralExpression(value)) {
          let opaque = false;
          for (const property of value.properties) {
            if (ts.isSpreadAssignment(property)) {
              opaque = true;
              continue;
            }
            if (ts.isShorthandPropertyAssignment(property)) {
              if (property.name.text === propName) {
                values.push(property.name);
                return;
              }
              continue;
            }
            if (!ts.isPropertyAssignment(property)) {
              opaque = true;
              continue;
            }
            const key =
              ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name) ? property.name.text : undefined;
            if (key === undefined) {
              opaque = true;
              continue;
            }
            if (key === propName) {
              values.push(property.initializer);
              return;
            }
          }
          if (opaque) values.push(value);
          return;
        }
        values.push(value);
      };

      try {
        for (const [, source] of sources) {
          const visit = (node: import('typescript').Node): void => {
            if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
              const tag = node.tagName;
              if (ts.isIdentifier(tag) && canonical(checker.getSymbolAtLocation(tag)) === ownerSymbol) {
                for (const attribute of node.attributes.properties) {
                  if (ts.isJsxSpreadAttribute(attribute)) {
                    pushSpread(attribute.expression);
                    continue;
                  }
                  if (!ts.isJsxAttribute(attribute) || attribute.name.getText(source) !== propName) continue;
                  const initializer = attribute.initializer;
                  if (initializer && ts.isJsxExpression(initializer) && initializer.expression) {
                    values.push(initializer.expression);
                  }
                }
              }
            }
            ts.forEachChild(node, visit);
          };
          visit(source);
        }
      } finally {
        inFlight.delete(propName);
      }
      byProp.set(propName, values);
      return values;
    };

    /**
     * A registry leaf: plain data, or a pure value builder whose own arguments
     * are registry leaves. `isPlainData` inside the purity prover stops at calls
     * on purpose - a stamp argument that calls things must be hoisted - so the
     * registry shape needs its own, narrower test.
     */
    const isRegistryLeaf = (expression: import('typescript').Expression, depth = 0): boolean => {
      if (depth > 8) return false;
      const node = unwrapped(ts, expression);
      if (
        ts.isStringLiteralLike(node) ||
        ts.isNumericLiteral(node) ||
        ts.isNoSubstitutionTemplateLiteral(node) ||
        node.kind === ts.SyntaxKind.TrueKeyword ||
        node.kind === ts.SyntaxKind.FalseKeyword ||
        node.kind === ts.SyntaxKind.NullKeyword
      ) {
        return true;
      }
      if (ts.isTemplateExpression(node)) return node.templateSpans.every((span) => isRegistryLeaf(span.expression, depth + 1));
      if (ts.isCallExpression(node)) {
        if (node.questionDotToken) return false;
        const helper = resolveHelper(node.expression);
        if (helper !== 'sid' && helper !== 'factory' && helper !== 'bareFactory' && helper !== 'unsafeId' && helper !== 'ns') {
          return false;
        }
        return node.arguments.every((argument) => !ts.isSpreadElement(argument) && isRegistryLeaf(argument, depth + 1));
      }
      if (ts.isObjectLiteralExpression(node)) {
        return node.properties.every(
          (property) => ts.isPropertyAssignment(property) && isRegistryLeaf(property.initializer, depth + 1),
        );
      }
      if (ts.isArrayLiteralExpression(node)) {
        return node.elements.every((element) => !ts.isSpreadElement(element) && isRegistryLeaf(element, depth + 1));
      }
      return false;
    };

    /**
     * A hand-written registry module: `export const ids = { a: sid('...'), b:
     * factory('...') }`. Its leaves are plain data or pure builders, so the
     * binding carries test ID values and nothing else. A component-local const is
     * not a registry, and one leaf that calls user code disqualifies the object.
     */
    /** The CLI's own convention: a `*.testids.ts` module is a registry by opt-in. */
    const isTestIdsModule = (file: string): boolean => /\.testids\.[cm]?[jt]sx?$/.test(file.split('\\').join('/'));

    /**
     * True when the object/array carries at least one leaf built by a package
     * builder. Shape alone is not evidence: any module-level config object of
     * plain strings (`WHITELIST_DOMAINS`, `feedUrls`, `defaults`) has exactly the
     * registry shape, and treating it as one turned ordinary application data
     * into TESTID_IN_BUSINESS_CODE.
     */
    const hasBuilderLeaf = (expression: import('typescript').Expression, depth = 0): boolean => {
      if (depth > 8) return false;
      const node = unwrapped(ts, expression);
      if (ts.isCallExpression(node) && !node.questionDotToken) {
        const helper = resolveHelper(node.expression);
        return (
          helper === 'sid' ||
          helper === 'factory' ||
          helper === 'bareFactory' ||
          helper === 'unsafeId' ||
          helper === 'ns' ||
          helper === 'defineTestId' ||
          helper === 'defineTestIdScope'
        );
      }
      if (ts.isObjectLiteralExpression(node)) {
        return node.properties.some(
          (property) => ts.isPropertyAssignment(property) && hasBuilderLeaf(property.initializer, depth + 1),
        );
      }
      if (ts.isArrayLiteralExpression(node)) {
        return node.elements.some((element) => !ts.isSpreadElement(element) && hasBuilderLeaf(element, depth + 1));
      }
      return false;
    };

    const handwrittenRegistrySymbols = new Map<import('typescript').Symbol, boolean>();
    const isHandwrittenRegistry = (symbol: import('typescript').Symbol | undefined): boolean => {
      if (!symbol) return false;
      const memo = handwrittenRegistrySymbols.get(symbol);
      if (memo !== undefined) return memo;
      handwrittenRegistrySymbols.set(symbol, false); // recursion guard
      const declaration = symbol.valueDeclaration;
      let verdict = false;
      if (declaration && ts.isVariableDeclaration(declaration) && declaration.initializer) {
        const initializer = unwrapped(ts, declaration.initializer);
        // Positive evidence only: a builder leaf, or the `*.testids.ts` opt-in.
        // An app config object of plain strings is data, not a registry.
        verdict =
          ts.isSourceFile(declaration.parent.parent.parent) &&
          (ts.isObjectLiteralExpression(initializer) || ts.isArrayLiteralExpression(initializer)) &&
          isRegistryLeaf(initializer) &&
          (hasBuilderLeaf(initializer) || isTestIdsModule(declaration.getSourceFile().fileName));
      }
      handwrittenRegistrySymbols.set(symbol, verdict);
      return verdict;
    };

    /** `ids.hero.title`, `ids.row('k1')` — a chain whose root is a hand-written registry. */
    const chainRootsAtHandwrittenRegistry = (expression: import('typescript').Expression, depth = 0): boolean => {
      if (depth > 8) return false;
      const node = unwrapped(ts, expression);
      if (ts.isIdentifier(node)) return isHandwrittenRegistry(canonical(checker.getSymbolAtLocation(node)));
      if (ts.isPropertyAccessExpression(node) && !node.questionDotToken) {
        return chainRootsAtHandwrittenRegistry(node.expression, depth + 1);
      }
      if (ts.isCallExpression(node) && !node.questionDotToken) {
        return chainRootsAtHandwrittenRegistry(node.expression, depth + 1);
      }
      return false;
    };

    const locOf = (file: string, pos: number): string => {
      const source = sources.get(file);
      const rel = relative(root, file).split('\\').join('/');
      if (!source) return `${rel}:${pos}`;
      const lc = source.getLineAndCharacterOfPosition(pos);
      return `${rel}:${lc.line + 1}:${lc.character + 1}`;
    };

    /**
     * Everything the declarations and builder calls can emit, so the artifact
     * scan looks for real IDs instead of guessing. Only literal calls are
     * recorded: a computed argument cannot be named, and the analysis already
     * refuses it where it matters.
     */
    scanTokens = new Map();
    const recordToken = (value: string, kind: 'exact' | 'prefix', file: string, pos: number): void => {
      if (value.length < 5 || scanTokens.has(value)) return;
      scanTokens.set(value, { kind, at: locOf(file, pos) });
    };
    const literalText = (expression: import('typescript').Expression): string | undefined => {
      const node = unwrapped(ts, expression);
      if (ts.isStringLiteralLike(node) || ts.isNumericLiteral(node)) return node.text;
      return undefined;
    };
    for (const [file, source] of sources) {
      const visit = (node: import('typescript').Node): void => {
        if (ts.isCallExpression(node) && !node.questionDotToken) {
          const helper = resolveHelper(node.expression);
          const args = node.arguments.map((argument) => (ts.isSpreadElement(argument) ? undefined : literalText(argument)));
          if (helper === 'sid' || helper === 'unsafeId') {
            if (args.length && args.every((part): part is string => part !== undefined)) {
              recordToken(args.filter((part) => part !== '').join('-'), 'exact', file, node.getStart(source));
            }
          } else if (helper === 'factory' || helper === 'bareFactory') {
            if (args[0] !== undefined) recordToken(args[0], 'prefix', file, node.getStart(source));
          } else if (helper === 'defineTestId' && args[0] !== undefined) {
            const path = args[0];
            let type = 'static';
            let explicitValue: string | undefined;
            let explicitPrefix: string | undefined;
            const optionsArg = node.arguments[1];
            if (optionsArg && ts.isObjectLiteralExpression(unwrapped(ts, optionsArg))) {
              for (const property of (unwrapped(ts, optionsArg) as import('typescript').ObjectLiteralExpression).properties) {
                if (!ts.isPropertyAssignment(property) || !property.name) continue;
                const name = property.name.getText(source);
                const value = literalText(property.initializer);
                if (name === 'type' && value) type = value;
                if (name === 'value') explicitValue = value;
                if (name === 'prefix') explicitPrefix = value;
              }
            }
            if (type === 'factory') recordToken(explicitPrefix ?? testIdPathToValue(path), 'prefix', file, node.getStart(source));
            else if (type !== 'bare') recordToken(explicitValue ?? testIdPathToValue(path), 'exact', file, node.getStart(source));
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }

    const removedNamesByFile = new Map<string, Set<string>>();
    const recordRemovedName = (file: string, name: string): void => {
      let names = removedNamesByFile.get(file);
      if (!names) removedNamesByFile.set(file, (names = new Set()));
      names.add(name);
    };

    /**
     * References to a symbol.
     *
     * `canonicalize` matches through import aliases and re-export chains, which
     * is what makes a read in another module visible. Liveness of a *local*
     * import binding must not canonicalize: otherwise any other file's use of the
     * same target would keep this binding alive.
     */
    const findReferences = (
      symbol: import('typescript').Symbol,
      canonicalize: boolean,
    ): { node: import('typescript').Node; file: string; source: import('typescript').SourceFile }[] => {
      const refs: { node: import('typescript').Node; file: string; source: import('typescript').SourceFile }[] = [];
      for (const source of program.getSourceFiles()) {
        const file = pathKey(source.fileName);
        if (!fileSet.has(file) || source.isDeclarationFile) continue;
        const visit = (node: import('typescript').Node): void => {
          if (ts.isIdentifier(node)) {
            // `{ panel }` reads the binding, but the checker resolves the shorthand
            // NAME to the property symbol of the literal. Asking for the value
            // symbol is what makes the read visible; without it the index saw a
            // binding whose only reader was the stamp we delete, removed it, and
            // shipped `props = { panel }` into a ReferenceError.
            const parent = node.parent;
            const shorthand =
              parent && ts.isShorthandPropertyAssignment(parent) && parent.name === node ? parent : undefined;
            const found = shorthand
              ? checker.getShorthandAssignmentValueSymbol(shorthand) ?? checker.getSymbolAtLocation(node)
              : checker.getSymbolAtLocation(node);
            const matches = canonicalize ? Boolean(found) && canonical(found) === symbol : found === symbol;
            if (matches) refs.push({ node, file, source });
          }
          ts.forEachChild(node, visit);
        };
        visit(source);
      }
      return refs;
    };

    /**
     * What a reference means for the removal decision. Only `runtime` blocks it:
     * specifier names, type positions, consumed stamps and ranges inside another
     * removed declaration do not keep a declaration alive.
     */
    const classifyReference = (
      ref: { node: import('typescript').Node; source: import('typescript').SourceFile },
      declarationName: import('typescript').Node,
    ): 'stamp' | 'import' | 'export' | 'type' | 'removed' | 'runtime' => {
      if (ref.node === declarationName) return 'removed';
      const pos = ref.node.getStart(ref.source);
      if (inRanges(consumedByFile.get(pathKey(ref.source.fileName)) ?? [], pos)) return 'stamp';
      if (inRanges(removedDeclRangesByFile.get(pathKey(ref.source.fileName)) ?? [], pos)) return 'removed';
      const parent = ref.node.parent;
      if (ts.isImportSpecifier(parent) && (parent.name === ref.node || parent.propertyName === ref.node)) return 'import';
      if (ts.isNamespaceImport(parent) && parent.name === ref.node) return 'import';
      if (ts.isExportSpecifier(parent) && (parent.name === ref.node || parent.propertyName === ref.node)) return 'export';
      // `{ panel }` keeps the binding alive exactly like `{ panel: panel }`: it is
      // a read of it. The removal index and the post-transform net must agree,
      // or one deletes what the other still reports.
      if (ts.isShorthandPropertyAssignment(parent) && parent.name === ref.node) return 'runtime';
      // Type positions are erased before runtime and cannot dangle.
      for (
        let node: import('typescript').Node | undefined = ref.node.parent;
        node && !ts.isStatement(node);
        node = node.parent
      ) {
        if (node.kind >= ts.SyntaxKind.FirstTypeNode && node.kind <= ts.SyntaxKind.LastTypeNode) return 'type';
      }
      return 'runtime';
    };

    const effectFreeModules = new Map<string, boolean>();

    /** True when the resolved package manifest declares `"sideEffects": false`. */
    const packageDeclaresNoSideEffects = (resolvedFile: string): boolean => {
      let dir = dirname(resolvedFile);
      for (let depth = 0; depth < 12; depth++) {
        const manifest = join(dir, 'package.json');
        if (existsSync(manifest)) {
          try {
            return (JSON.parse(readFileSync(manifest, 'utf8')) as { sideEffects?: unknown }).sideEffects === false;
          } catch {
            return false;
          }
        }
        const parent = dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
      return false;
    };

    /**
     * True when importing the module provably only reads: our own generated
     * registry, or a package that declares `"sideEffects": false`. A local module
     * is never assumed inert, so a removed import keeps `import '...'` instead of
     * silently dropping a module whose evaluation the application depends on.
     */
    /**
     * True when evaluating the module can only declare.
     *
     * Whitelist, not blacklist: only declarations, type-only statements and
     * imports/re-exports whose own target is inert may appear. Anything that can
     * run code at module evaluation - an expression statement, a top-level `if`,
     * `for`, `try`, a static block - keeps the import alive, because a
     * re-exporting barrel (`export { stamp } from './tick'`) evaluates its
     * target, and dropping the barrel on the way out silently skipped the
     * initialisation the application depends on.
     */
    const hasNoTopLevelEffect = (file: string, text: string, source: import('typescript').SourceFile | undefined, visiting = new Set<string>()): boolean => {
      if (visiting.has(file)) return false;
      visiting.add(file);
      try {
        // When the module is part of the program, the checker resolves reads
        // (locals, imports, re-exports, namespace members) to real declarations.
        const parsed = source ?? ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
        const canResolve = source !== undefined;
        /**
         * Reads of built-in globals never run user code: their members are data
         * or built-in functions, not accessors installed by the program.
         */
        const SAFE_GLOBAL_READS = new Set([
          'Math', 'JSON', 'Object', 'Array', 'String', 'Number', 'Boolean', 'BigInt', 'Symbol', 'Date',
          'RegExp', 'Error', 'TypeError', 'RangeError', 'SyntaxError', 'Promise', 'Map', 'Set', 'WeakMap',
          'WeakSet', 'Reflect', 'Intl', 'console', 'process', 'undefined',
        ]);
        const propertyNameText = (name: import('typescript').PropertyName | undefined): string | undefined =>
          name && !ts.isComputedPropertyName(name) &&
          (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name))
            ? name.text
            : undefined;
        /**
         * The key a computed member name evaluates to when it is statically
         * knowable: `[name]` with `const name = 'boot'` names `boot`. A computed
         * name that cannot be resolved could be any key - including the one
         * being read - and counts as that key.
         */
        const computedMemberKey = (expression: import('typescript').Expression): string | undefined => {
          const value = unwrapped(ts, expression);
          if (ts.isStringLiteralLike(value) || ts.isNoSubstitutionTemplateLiteral(value) || ts.isNumericLiteral(value)) {
            return value.text;
          }
          if (ts.isIdentifier(value) && canResolve) {
            const declaration = canonical(checker.getSymbolAtLocation(value))?.valueDeclaration;
            if (
              declaration &&
              ts.isVariableDeclaration(declaration) &&
              declaration.initializer &&
              (ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const) !== 0
            ) {
              return computedMemberKey(declaration.initializer);
            }
          }
          return undefined;
        };
        /** The name a member/property declares, computed names included when resolvable. */
        const declaredName = (name: import('typescript').PropertyName | undefined): string | undefined => {
          const direct = propertyNameText(name);
          if (direct !== undefined) return direct;
          if (name && ts.isComputedPropertyName(name)) return computedMemberKey(name.expression);
          return undefined;
        };
        const isPrimitiveLiteral = (node: import('typescript').Expression): boolean =>
          ts.isStringLiteralLike(node) || ts.isNumericLiteral(node) ||
          node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword ||
          node.kind === ts.SyntaxKind.NullKeyword;
        /** True when reading `propName` off an object literal can run user code. */
        const literalMemberRunsCode = (
          literal: import('typescript').ObjectLiteralExpression,
          propName: string,
        ): boolean => {
          for (const property of literal.properties) {
            const name = declaredName(property.name);
            // A computed key that cannot be resolved could be `propName` and
            // could hold an accessor under it.
            if (name === undefined) return true;
            if (name !== propName) continue;
            if (ts.isGetAccessorDeclaration(property) || ts.isSetAccessorDeclaration(property)) return true;
            // A spread can carry an accessor under any name.
            if (ts.isSpreadAssignment(property)) return true;
            if (property.name && ts.isComputedPropertyName(property.name)) return true;
            return false;
          }
          return false;
        };
        /** True when reading `propName` off the value a declaration holds can run code. */
        const declarationReadRunsCode = (declaration: import('typescript').Node, propName: string): boolean => {
          if (ts.isClassDeclaration(declaration)) {
            // A base class can hold the accessor on the class's own prototype chain.
            if ((declaration.heritageClauses ?? []).length > 0) return true;
            // Every member named `propName` counts, not only the first one: an
            // instance field (`readonly boot = 0`) declared before
            // `static get boot()` does not shadow the static accessor when the
            // read is `Init.boot` - the class object holds the static one.
            for (const member of declaration.members) {
              const nameNode = (member as { name?: import('typescript').PropertyName }).name;
              // A semicolon member declares nothing.
              if (!nameNode) continue;
              const name = declaredName(nameNode);
              // A computed name that cannot be resolved could be `propName`
              // (`static get [name]()` with `const name = 'boot'` reads as
              // `Init.boot` and runs the accessor at module evaluation).
              if (name === undefined) return true;
              if (name !== propName) {
                continue;
              }
              const isStatic =
                ts.canHaveModifiers(member) &&
                (ts.getModifiers(member) ?? []).some((modifier) => modifier.kind === ts.SyntaxKind.StaticKeyword);
              // An instance member read off the class itself is undefined and runs nothing.
              if (!isStatic) continue;
              if (ts.isGetAccessorDeclaration(member) || ts.isSetAccessorDeclaration(member)) return true;
              const initializer = (member as { initializer?: import('typescript').Expression }).initializer;
              if (initializer && runsCode(initializer)) return true;
            }
            return false;
          }
          // A namespace object holds data and function properties; reading one runs
          // nothing, and an enum member is a plain value.
          if (ts.isModuleDeclaration(declaration) || ts.isEnumDeclaration(declaration)) return false;
          if (ts.isVariableDeclaration(declaration) || ts.isPropertyAssignment(declaration)) {
            const initializer = declaration.initializer ? unwrapped(ts, declaration.initializer) : undefined;
            if (!initializer) return true;
            if (ts.isObjectLiteralExpression(initializer)) return literalMemberRunsCode(initializer, propName);
            // A primitive holds no accessor of its own.
            if (isPrimitiveLiteral(initializer)) return false;
            // Unknown shape (a call, an import, a class instance): it may be a
            // Proxy or carry an accessor.
            return true;
          }
          return true;
        };
        /** True when reading `propName` off `base` can run user code. */
        const memberReadRunsCode = (base: import('typescript').Expression, propName: string): boolean => {
          const node = unwrapped(ts, base);
          if (ts.isObjectLiteralExpression(node)) return literalMemberRunsCode(node, propName);
          // An array literal indexed by a static key reads a plain element.
          if (ts.isArrayLiteralExpression(node)) return false;
          if (!canResolve) return true;
          if (ts.isIdentifier(node)) {
            if (SAFE_GLOBAL_READS.has(node.text)) return false;
            const symbol = canonical(checker.getSymbolAtLocation(node));
            const declaration = symbol?.valueDeclaration ?? symbol?.declarations?.[0];
            return declaration ? declarationReadRunsCode(declaration, propName) : true;
          }
          // A member chain (`Mod.config.env`) or any other shape the checker
          // cannot pin to one declaration stays conservative.
          return true;
        };
        /** The statically known key of an element access: a literal. */
        const staticReadKey = (expression: import('typescript').Expression | undefined): string | undefined => {
          if (!expression) return undefined;
          const value = unwrapped(ts, expression);
          if (ts.isStringLiteralLike(value) || ts.isNoSubstitutionTemplateLiteral(value) || ts.isNumericLiteral(value)) {
            return value.text;
          }
          return undefined;
        };
        /**
         * True when this property/element read can run user code: the read
         * executes an accessor (`const boot = Init.boot` runs a static getter
         * at module evaluation) or a Proxy trap, and the module was counted as
         * declaration-only, so the import vanished together with the effect.
         */
        function readRunsCode(
          node: import('typescript').PropertyAccessExpression | import('typescript').ElementAccessExpression,
        ): boolean {
          if (ts.isElementAccessExpression(node) && node.argumentExpression && runsCode(node.argumentExpression)) {
            return true;
          }
          const propName = ts.isPropertyAccessExpression(node) ? node.name.text : staticReadKey(node.argumentExpression);
          if (propName === undefined) return true;
          return memberReadRunsCode(node.expression, propName);
        }
        const runsCode = (node: import('typescript').Node): boolean => {
          // A property read can run an accessor; a call or a write is checked below.
          if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) return readRunsCode(node);
          if (ts.isCallExpression(node) || ts.isNewExpression(node) || ts.isAwaitExpression(node)) return true;
          if (ts.isTaggedTemplateExpression(node) || ts.isYieldExpression(node)) return true;
          // `static { state.value++ }` mutates at class definition; `delete x.y`
          // does the same. Both were read as inert and the import vanished.
          if (ts.isPostfixUnaryExpression(node) || ts.isDeleteExpression(node)) return true;
          if (
            ts.isPrefixUnaryExpression(node) &&
            (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)
          ) {
            return true;
          }
          if (
            ts.isBinaryExpression(node) &&
            node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
            node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
          ) {
            return true;
          }
          let found = false;
          ts.forEachChild(node, (child) => {
            if (!found && runsCode(child)) found = true;
          });
          return found;
        };
        const modifiersOf = (node: import('typescript').Node): readonly import('typescript').ModifierLike[] =>
          ts.canHaveModifiers(node) ? (ts.getModifiers(node) ?? []) : [];
        const isAmbient = (node: import('typescript').Node): boolean =>
          modifiersOf(node).some((modifier) => modifier.kind === ts.SyntaxKind.DeclareKeyword);
        // A decorator is not a modifier in the modern API: `@seal class X` runs
        // `seal` when the class is defined.
        const isDecorated = (node: import('typescript').Node): boolean =>
          ts.canHaveDecorators(node) && (ts.getDecorators(node)?.length ?? 0) > 0;
        /**
         * A class is definition-time code: the heritage expression is evaluated,
         * a computed member name is computed for instance members too, static
         * fields and blocks run, and a decorator runs when the class is defined.
         * Only instance field values wait for construction.
         */
        const classIsInert = (node: import('typescript').ClassDeclaration): boolean => {
          if (isDecorated(node)) return false;
          for (const clause of node.heritageClauses ?? []) {
            for (const type of clause.types) {
              if (runsCode(type.expression)) return false;
            }
          }
          return node.members.every((member) => {
            if (ts.isSemicolonClassElement(member)) return true;
            if (isDecorated(member)) return false;
            // `class Init { [(document.title = 'x', 'key')]() {} }` initialises the
            // page when the class is defined, not when an instance is built.
            const name = (member as { name?: import('typescript').PropertyName }).name;
            if (name && ts.isComputedPropertyName(name) && runsCode(name.expression)) return false;
            if (ts.isClassStaticBlockDeclaration(member)) return !runsCode(member);
            const isStatic = modifiersOf(member).some((modifier) => modifier.kind === ts.SyntaxKind.StaticKeyword);
            if (!isStatic) return true;
            const initializer = (member as { initializer?: import('typescript').Expression }).initializer;
            return !initializer || !runsCode(initializer);
          });
        };
        /**
         * A binding pattern is evaluated with the declaration: `const { title =
         * (document.title = 'x') } = config` sets the title when the module loads,
         * and `const { [key()]: v } = obj` runs `key` to read the property. The
         * declaration's initialiser says nothing about either.
         */
        const patternRunsCode = (name: import('typescript').BindingName): boolean => {
          if (ts.isIdentifier(name)) return false;
          let found = false;
          const walk = (node: import('typescript').Node): void => {
            if (found) return;
            if (ts.isBindingElement(node)) {
              const property = node.propertyName;
              if (property && ts.isComputedPropertyName(property) && runsCode(property.expression)) {
                found = true;
                return;
              }
              if (node.initializer && runsCode(node.initializer)) {
                found = true;
                return;
              }
            }
            ts.forEachChild(node, walk);
          };
          walk(name);
          return found;
        };

        /**
         * The statements that run when the module (or a namespace body) evaluates.
         * A namespace is an IIFE: its exported consts are assigned when it runs,
         * so a `namespace Init { export const marker = document.title = 'x' }`
         * initialises the page on import and is not a declaration only.
         */
        const statementsAreInert = (statements: readonly import('typescript').Node[]): boolean => {
          for (const statement of statements) {
            if (ts.isImportDeclaration(statement)) {
              const clause = statement.importClause;
              if (!clause) return false;
              if (clause.isTypeOnly) continue;
              const specifier = statement.moduleSpecifier;
              if (!ts.isStringLiteralLike(specifier)) return false;
              if (!isEffectFreeModule(specifier.text, file, visiting)) return false;
              continue;
            }
            if (ts.isImportEqualsDeclaration(statement)) {
              if (statement.isTypeOnly) continue;
              return false;
            }
            if (ts.isExportDeclaration(statement)) {
              if (statement.isTypeOnly) continue;
              const specifier = statement.moduleSpecifier;
              if (!specifier) continue;
              if (!ts.isStringLiteralLike(specifier)) return false;
              if (!isEffectFreeModule(specifier.text, file, visiting)) return false;
              continue;
            }
            if (ts.isExportAssignment(statement)) {
              if (runsCode(statement.expression)) return false;
              continue;
            }
            if (ts.isVariableStatement(statement)) {
              for (const declaration of statement.declarationList.declarations) {
                if (declaration.initializer && runsCode(declaration.initializer)) return false;
                if (patternRunsCode(declaration.name)) return false;
              }
              continue;
            }
            if (ts.isFunctionDeclaration(statement) || ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) {
              continue;
            }
            if (ts.isModuleDeclaration(statement)) {
              if (isAmbient(statement)) continue;
              if (!statement.body || !ts.isModuleBlock(statement.body)) return false;
              if (!statementsAreInert(statement.body.statements)) return false;
              continue;
            }
            // An enum object is built at evaluation: `enum E { A = init() }` runs
            // `init` on import.
            if (ts.isEnumDeclaration(statement)) {
              for (const member of statement.members) {
                if (member.initializer && runsCode(member.initializer)) return false;
              }
              continue;
            }
            if (ts.isClassDeclaration(statement)) {
              if (!classIsInert(statement)) return false;
              continue;
            }
            if (ts.isEmptyStatement(statement)) continue;
            // An expression statement, a top-level `if`/`for`/`while`/`try`/`switch`,
            // a labelled block: any of them can run code, and `if (cond) { document
            // .title = 'x' }` is exactly the initialisation a consumer writes.
            return false;
          }
          return true;
        };
        return statementsAreInert(parsed.statements);
      } finally {
        visiting.delete(file);
      }
    };

    const isEffectFreeModule = (
      moduleName: string,
      fromFile: string,
      visiting: Set<string> = new Set(),
    ): boolean => {
      const key = `${dirname(fromFile)}|${moduleName}`;
      const cached = effectFreeModules.get(key);
      if (cached !== undefined) return cached;
      let verdict = false;
      const resolved = ts.resolveModuleName(moduleName, fromFile, compilerOptions, ts.sys).resolvedModule?.resolvedFileName;
      if (resolved) {
        const source = program.getSourceFile(resolved);
        const text = source ? source.text : existsSync(resolved) ? readFileSync(resolved, 'utf8') : '';
        const inside = !relative(root, pathKey(resolved)).startsWith('..');
        if (text.startsWith(GENERATOR_HEADER)) verdict = true;
        else if (inside) verdict = hasNoTopLevelEffect(resolved, text, source ?? undefined, visiting);
        else verdict = packageDeclaresNoSideEffects(resolved);
      }
      effectFreeModules.set(key, verdict);
      return verdict;
    };

    /**
     * The key of a member, when the code fixes it.
     *
     * Only a `const` decides: `let key = 'data-safe'` says what the value was, not
     * what it is when the element renders, and a later assignment can make it the
     * policed attribute. An unresolved key is treated as genuinely unknown.
     */
    const staticKeyName = (name: import('typescript').PropertyName): string | undefined => {
      if (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNoSubstitutionTemplateLiteral(name)) {
        return name.text;
      }
      // A numeric key fixes its name too: `{ 0: x }` and `{ [0]: x }` both name "0".
      if (ts.isNumericLiteral(name)) return name.text;
      if (!ts.isComputedPropertyName(name)) return undefined;
      const value = unwrapped(ts, name.expression);
      if (ts.isStringLiteralLike(value) || ts.isNoSubstitutionTemplateLiteral(value)) return value.text;
      if (ts.isNumericLiteral(value)) return value.text;
      if (ts.isIdentifier(value)) {
        const declaration = canonical(checker.getSymbolAtLocation(value))?.valueDeclaration;
        if (
          declaration &&
          ts.isVariableDeclaration(declaration) &&
          declaration.initializer &&
          (ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const) !== 0
        ) {
          const initializer = unwrapped(ts, declaration.initializer);
          if (ts.isStringLiteralLike(initializer) || ts.isNoSubstitutionTemplateLiteral(initializer)) {
            return initializer.text;
          }
        }
      }
      return undefined;
    };

    /**
     * The statically known key of an element access: a literal, or a const bound
     * to a literal. Anything else is computed at runtime.
     */
    const staticAccessKey = (expression: import('typescript').Expression | undefined): string | undefined => {
      if (!expression) return undefined;
      const value = unwrapped(ts, expression);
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
     * The policed name, compared the way the DOM compares it.
     *
     * `setAttribute` and the HTML parser both fold ASCII case, so `DATA-TESTID` in
     * JSX and `'DATA-TESTID'` in a spread key ship the very attribute this build
     * removes. Comparing the spelling let both through.
     */
    const isPolicedName = (name: string | undefined): boolean =>
      name !== undefined && name.toLowerCase() === attribute.toLowerCase();

    /**
     * The literals held by the member `wanted` of the given base literals:
     * `{...box.attrs}` reads the literal assigned to `attrs` inside `box`.
     */
    function memberLiterals(
      literals: readonly import('typescript').ObjectLiteralExpression[],
      wanted: string,
      depth: number,
    ): import('typescript').ObjectLiteralExpression[] {
      const out: import('typescript').ObjectLiteralExpression[] = [];
      for (const literal of literals) {
        for (const property of literal.properties) {
          if (ts.isPropertyAssignment(property) && staticKeyName(property.name) === wanted) {
            out.push(...spreadLiterals(property.initializer, depth + 1));
          }
        }
      }
      return out;
    }

    /**
     * The object literals a spread value can hold.
     *
     * `{...attrs}` names a local object, `{...attrs()}` returns one, and a nested
     * spread carries another: all of them are literals in everything but name, so
     * their members are read where they are written. A value the build cannot
     * follow (a parameter, an import, a call into another module) yields nothing
     * here and stays a data read - the artifact scan is what covers it.
     */
    const spreadLiterals = (
      expression: import('typescript').Expression,
      depth = 0,
    ): import('typescript').ObjectLiteralExpression[] => {
      if (depth > 6) return [];
      const node = unwrapped(ts, expression);
      if (ts.isObjectLiteralExpression(node)) return [node];
      if (ts.isConditionalExpression(node)) {
        return [...spreadLiterals(node.whenTrue, depth + 1), ...spreadLiterals(node.whenFalse, depth + 1)];
      }
      // `{...(ready && attrs)}`, `{...(attrs ?? {})}`, `{...(first, attrs)}`: every
      // branch can be the object the element receives.
      if (ts.isBinaryExpression(node)) {
        const kind = node.operatorToken.kind;
        if (kind === ts.SyntaxKind.CommaToken) return spreadLiterals(node.right, depth + 1);
        if (
          kind === ts.SyntaxKind.AmpersandAmpersandToken ||
          kind === ts.SyntaxKind.BarBarToken ||
          kind === ts.SyntaxKind.QuestionQuestionToken
        ) {
          return [...spreadLiterals(node.left, depth + 1), ...spreadLiterals(node.right, depth + 1)];
        }
      }
      if (ts.isIdentifier(node)) {
        const declaration = canonical(checker.getSymbolAtLocation(node))?.valueDeclaration;
        // Only a const: a `let` may be reassigned before the element renders.
        if (
          declaration &&
          ts.isVariableDeclaration(declaration) &&
          declaration.initializer &&
          (ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const) !== 0
        ) {
          return spreadLiterals(declaration.initializer, depth + 1);
        }
        return [];
      }
      // `{...box.attrs}` and `{...box['attrs']}`: the spread value is a member of
      // a local object, so the literal lives one level down and its members are
      // read there too.
      if (ts.isPropertyAccessExpression(node) && !node.questionDotToken) {
        return memberLiterals(spreadLiterals(node.expression, depth + 1), node.name.text, depth);
      }
      if (ts.isElementAccessExpression(node)) {
        const key = staticAccessKey(node.argumentExpression);
        const base = spreadLiterals(node.expression, depth + 1);
        if (key === undefined) {
          // The key is computed at runtime, so any member of the base can be read:
          // the union of all of them is what the element may receive.
          const out: import('typescript').ObjectLiteralExpression[] = [];
          for (const literal of base) {
            for (const property of literal.properties) {
              if (ts.isPropertyAssignment(property)) out.push(...spreadLiterals(property.initializer, depth + 1));
            }
          }
          return out;
        }
        return memberLiterals(base, key, depth);
      }
      if (ts.isCallExpression(node)) {
        const declaration = canonical(checker.getSymbolAtLocation(node.expression))?.valueDeclaration;
        const body = declaration && ts.isFunctionDeclaration(declaration)
          ? declaration
          : declaration && ts.isVariableDeclaration(declaration) && declaration.initializer
            ? unwrapped(ts, declaration.initializer)
            : undefined;
        if (body && ts.isFunctionLike(body)) {
          return returnedExpressions(ts, body).flatMap((returned) => spreadLiterals(returned, depth + 1));
        }
      }
      return [];
    };

    /**
     * What a spread value says about the policed attribute.
     *
     * Every kind of member is read, because `loaders` writes attributes the same
     * way whatever built them: an object literal, a nested spread, a `const`
     * object, a helper that returns one. A key the build cannot read is reported
     * as unknown - `{ get [key]() {} }` ships the attribute exactly like
     * `{ 'data-testid': … }` does, and nothing else notices a computed accessor.
     * A value the build cannot follow (a parameter, an import) yields nothing
     * here and stays data forwarding.
     */
    interface SpreadScan {
      readonly raw: import('typescript').Node[];
      readonly unknown?: import('typescript').Node;
    }

    const scanSpread = (expression: import('typescript').Expression, depth = 0): SpreadScan => {
      const raw: import('typescript').Node[] = [];
      let unknown: import('typescript').Node | undefined;
      if (depth > 6) return { raw, unknown };
      for (const literal of spreadLiterals(expression, depth)) {
        for (const property of literal.properties) {
          if (ts.isSpreadAssignment(property)) {
            const nested = scanSpread(property.expression, depth + 1);
            raw.push(...nested.raw);
            if (!unknown) unknown = nested.unknown;
            continue;
          }
          if (ts.isShorthandPropertyAssignment(property)) {
            // `{ 'data-testid': value }` and `{ value }` name the same key space.
            if (isPolicedName(property.name.text)) raw.push(property);
            continue;
          }
          const holder = property as unknown as { name?: import('typescript').PropertyName };
          const name = holder.name ? staticKeyName(holder.name) : undefined;
          if (name === undefined) {
            if (!unknown && holder.name) unknown = holder.name;
            continue;
          }
          if (isPolicedName(name)) raw.push(property);
        }
      }
      return { raw, unknown };
    };

    /**
     * A spread value the program itself can change.
     *
     * A `let` or `var` binding is written somewhere by definition, so the literal
     * it was initialised with is not what the element renders and no static rule
     * can exclude the attribute. A parameter or an import is data forwarding - the
     * value comes from outside this program - and stays a data read.
     */
    const reassignableSpread = (
      expression: import('typescript').Expression,
      depth = 0,
    ): import('typescript').Node | undefined => {
      if (depth > 6) return undefined;
      const node = unwrapped(ts, expression);
      if (ts.isConditionalExpression(node)) {
        return (
          reassignableSpread(node.whenTrue, depth + 1) ?? reassignableSpread(node.whenFalse, depth + 1)
        );
      }
      if (ts.isBinaryExpression(node)) {
        const kind = node.operatorToken.kind;
        if (kind === ts.SyntaxKind.CommaToken) return reassignableSpread(node.right, depth + 1);
        if (
          kind === ts.SyntaxKind.AmpersandAmpersandToken ||
          kind === ts.SyntaxKind.BarBarToken ||
          kind === ts.SyntaxKind.QuestionQuestionToken
        ) {
          return reassignableSpread(node.left, depth + 1) ?? reassignableSpread(node.right, depth + 1);
        }
      }
      if (!ts.isIdentifier(node)) return undefined;
      const declaration = canonical(checker.getSymbolAtLocation(node))?.valueDeclaration;
      if (!declaration || !ts.isVariableDeclaration(declaration)) return undefined;
      if ((ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const) !== 0) return undefined;
      return node;
    };

    /**
     * A write into an object a spread reads after the object was declared.
     *
     * `const attrs = { 'aria-label': 'x' }; attrs[key] = v; <h1 {...attrs} />` looks
     * like a plain const spread, but the write can add the policed attribute with
     * a name composed at runtime, and the literal scanned at the declaration
     * cannot see it. The write is reported wherever it sits in the file, through
     * the root binding or an alias of it (`const alias = attrs`).
     */
    const mutationTracker = createMutationTracker({
      ts,
      checker,
      canonical,
      unwrapped: (expression) => unwrapped(ts, expression),
    });
    const calleeResolver = makeCalleeResolver({
      ts,
      checker,
      canonical,
      unwrapped: (expression) => unwrapped(ts, expression),
    });
    const { argumentAt, argCount } = makeCallArgsResolver({
      ts,
      checker,
      canonical,
      unwrapped: (expression) => unwrapped(ts, expression),
    });
    /**
     * The member chain of an expression from its root: `box.attrs` -> ['attrs'],
     * `box.attrs[key]` -> ['attrs', undefined] (the runtime key). Used to tell a
     * write that replaces the spread object outright (`box.attrs = …` where the
     * spread is `{...box.attrs}`) from a write into one of its named members
     * (`attrs.title = 'updated'`).
     */
    const memberChain = (expression: import('typescript').Expression, depth = 0): (string | undefined)[] => {
      if (depth > 8) return [];
      const node = unwrapped(ts, expression);
      if (ts.isPropertyAccessExpression(node) && !node.questionDotToken) {
        return [...memberChain(node.expression, depth + 1), node.name.text];
      }
      if (ts.isElementAccessExpression(node)) {
        return [...memberChain(node.expression, depth + 1), staticAccessKey(node.argumentExpression)];
      }
      return [];
    };

    /** True when `a` is a prefix of `b` (element-wise, `a.length <= b.length`). */
    const chainIsPrefix = (a: readonly (string | undefined)[], b: readonly (string | undefined)[]): boolean =>
      a.length <= b.length && a.every((value, index) => value === b[index]);

    /**
     * The `set` bodies a property descriptor installs, in both spellings:
     * `set: function (v) { … }` (a property assignment) and the shorthand method
     * `set(v) { … }` (a method declaration named `set`).
     */
    const descriptorSetterBodies = (descriptor: import('typescript').Node): import('typescript').Node[] => {
      const bodies: import('typescript').Node[] = [];
      if (!ts.isObjectLiteralExpression(descriptor)) return bodies;
      for (const property of descriptor.properties) {
        if (!property.name || staticKeyName(property.name) !== 'set') continue;
        if (ts.isPropertyAssignment(property)) bodies.push(unwrapped(ts, property.initializer));
        else if (ts.isMethodDeclaration(property)) bodies.push(property);
      }
      return bodies;
    };

    /**
     * Setter bodies installed by a keyed mutator (`Object.defineProperty(o, key,
     * { set(v) { … } })`), indexed per file, root symbol and key — so a write to
     * a statically named key can be checked for the setter it runs.
     */
    const definePropertySetters = new Map<import('typescript').SourceFile, Map<import('typescript').Symbol, Map<string, import('typescript').Node[]>>>();
    const collectDefinePropertySetters = (file: import('typescript').SourceFile): Map<import('typescript').Symbol, Map<string, import('typescript').Node[]>> => {
      const cached = definePropertySetters.get(file);
      if (cached) return cached;
      const byRoot = new Map<import('typescript').Symbol, Map<string, import('typescript').Node[]>>();
      definePropertySetters.set(file, byRoot);
      const walk = (node: import('typescript').Node): void => {
        if (
          ts.isCallExpression(node) &&
          KEYED_MUTATOR_CALLS.has(node.expression.getText()) &&
          node.arguments.length >= 3 &&
          node.arguments[2]
        ) {
          const key = staticAccessKey(node.arguments[1]);
          const root = rootIdentifier(node.arguments[0]);
          const rootSymbol = root ? canonical(checker.getSymbolAtLocation(root)) : undefined;
          const descriptor = unwrapped(ts, node.arguments[2]);
          if (key !== undefined && rootSymbol) {
            const setters = descriptorSetterBodies(descriptor);
            if (setters.length) {
              let byKey = byRoot.get(rootSymbol);
              if (!byKey) byRoot.set(rootSymbol, (byKey = new Map()));
              const list = byKey.get(key) ?? [];
              list.push(...setters);
              byKey.set(key, list);
            }
          }
        }
        ts.forEachChild(node, walk);
      };
      walk(file);
      return byRoot;
    };

    /** The root identifier of a member chain. */
    const rootIdentifier = (expression: import('typescript').Expression): import('typescript').Identifier | undefined => {
      let current = unwrapped(ts, expression);
      while (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current)) {
        current = unwrapped(ts, current.expression);
      }
      return ts.isIdentifier(current) ? current : undefined;
    };

    /**
     * The filter for the helpers a setter body calls with `this`: inside the
     * helper, a plain write to a statically named, non-policed key cannot add
     * the attribute; a mutator call or a computed/policed write can — exactly
     * what the direct walk below checks in the setter's own body.
     */
    const setterHelperFilter: MutationFilter = {
      keyIsSafe: (key, write) => !ts.isCallExpression(write) && key !== undefined && !isPolicedName(key),
    };

    /**
     * Whether a setter body can add the policed attribute: any member write
     * whose key is the attribute or cannot be read statically (`this[key] = v`),
     * any mutator call (`Object.defineProperty(this, 'data-testid', …)`), or a
     * call to a local helper that receives `this` and does either inside its own
     * body (`writeMarker(this)` runs `Object.defineProperty(target, key, …)`).
     */
    const setterBodyAddsAttribute = (body: import('typescript').Node): boolean => {
      let found = false;
      // Aliases of `this` inside the body: `const self = this; writeMarker(self)`.
      const thisAliases = new Set<import('typescript').Symbol>();
      let aliasesChanged = true;
      while (aliasesChanged) {
        aliasesChanged = false;
        const collectAliases = (node: import('typescript').Node): void => {
          if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
            const init = unwrapped(ts, node.initializer);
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
      const isThisArg = (expression: import('typescript').Expression): boolean => {
        const node = unwrapped(ts, expression);
        if (node.kind === ts.SyntaxKind.ThisKeyword) return true;
        if (ts.isIdentifier(node)) {
          const symbol = canonical(checker.getSymbolAtLocation(node));
          return symbol !== undefined && thisAliases.has(symbol);
        }
        return false;
      };
      const walk = (node: import('typescript').Node): void => {
        if (found) return;
        if (
          ts.isBinaryExpression(node) &&
          node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
          node.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
          (ts.isPropertyAccessExpression(node.left) || ts.isElementAccessExpression(node.left))
        ) {
          const key = ts.isPropertyAccessExpression(node.left)
            ? node.left.name.text
            : staticAccessKey(node.left.argumentExpression);
          if (key === undefined || isPolicedName(key)) {
            found = true;
            return;
          }
        }
        if (ts.isCallExpression(node) && node.arguments.length && MUTATOR_CALLS.has(node.expression.getText())) {
          found = true;
          return;
        }
        if (ts.isCallExpression(node)) {
          // A helper the setter passes `this` to runs on the object:
          // `writeMarker(this)` can add the attribute inside the helper's body —
          // local or IMPORTED or a NAMESPACE member (`helpers.writeMarker(this)`),
          // the callee resolves to its own module. A spread argument (`f(...args)`)
          // maps onto the tuple's elements.
          const callee = calleeResolver(node.expression);
          const entry = callee ? mutationTracker.mutatingEntryOf(callee, setterHelperFilter) : undefined;
          if (entry) {
            for (const index of entry.indexes) {
              const candidates = callArgIndexes(entry, index, argCount(node));
              for (const argIndex of candidates) {
                const resolved = argumentAt(node, argIndex);
                const args = resolved === 'any' ? node.arguments : resolved;
                if (args.some((arg) => isThisArg(arg))) {
                  found = true;
                  return;
                }
              }
            }
          }
        }
        ts.forEachChild(node, walk);
      };
      walk(body);
      return found;
    };

    /**
     * The actual effect of writing `key` through `write`: a setter for that key
     * runs — declared on the object, or installed by a keyed mutator elsewhere
     * on the same root — and its body may write the policed attribute even
     * though `key` itself is an ordinary name. Every spelling of the write runs
     * the setter: `attrs.title = v`, `attrs['title'] = v` and
     * `Reflect.set(attrs, 'title', v)` are the same operation.
     * `attrs.title = 'updated'` is safe only when no such setter can add
     * `data-testid`.
     */
    const writeRunsAttributeSetter = (write: import('typescript').Node, key: string): boolean => {
      const bodies: import('typescript').Node[] = [];
      const addBody = (fn: import('typescript').Node): void => {
        const body = (fn as unknown as { body?: import('typescript').Node }).body;
        if (ts.isFunctionLike(fn) && body) bodies.push(body);
      };
      // The setters that can run for a write of `writeKey` on `rootExpr`.
      const collectRootSetters = (rootExpr: import('typescript').Expression, writeKey: string): void => {
        // …declared on the object's type, wherever the accessor sits (the
        // property symbol of `attrs.title` and of `attrs['title']` alike)…
        const property = checker.getPropertyOfType(checker.getTypeAtLocation(rootExpr), writeKey);
        for (const declaration of property?.declarations ?? []) {
          if (ts.isSetAccessorDeclaration(declaration)) addBody(declaration);
        }
        const root = rootIdentifier(rootExpr);
        const rootSymbol = root ? canonical(checker.getSymbolAtLocation(root)) : undefined;
        if (rootSymbol) {
          // …installed by a keyed mutator on the same root elsewhere in the file…
          const byRoot = collectDefinePropertySetters(rootExpr.getSourceFile());
          for (const fn of byRoot.get(rootSymbol)?.get(writeKey) ?? []) addBody(fn);
          // …or declared in the root's object literal when an annotation hides
          // the accessor from the property symbol (`Record<string, string>`).
          const declared = rootSymbol.valueDeclaration;
          const initializer = declared && ts.isVariableDeclaration(declared) && declared.initializer ? unwrapped(ts, declared.initializer) : undefined;
          if (initializer && ts.isObjectLiteralExpression(initializer)) {
            for (const member of initializer.properties) {
              if (ts.isSetAccessorDeclaration(member) && staticKeyName(member.name) === writeKey) addBody(member);
            }
          }
        }
      };
      if (ts.isCallExpression(write)) {
        if (write.expression.getText() === 'Reflect.set' && write.arguments.length >= 3) {
          // `Reflect.set(o, key, v)` runs the setter for `key` on `o`; its third
          // argument is the value, not a descriptor.
          collectRootSetters(write.arguments[0], staticAccessKey(write.arguments[1]) ?? key);
        } else if (write.arguments.length >= 3) {
          // A keyed mutator installing a descriptor: its own `set` may add the attribute.
          for (const setter of descriptorSetterBodies(unwrapped(ts, write.arguments[2]))) addBody(setter);
        }
      } else if (ts.isPropertyAccessExpression(write) || ts.isElementAccessExpression(write)) {
        // A member write: the tracker hands over the assignment's left side.
        if (ts.isPropertyAccessExpression(write)) {
          const property = checker.getSymbolAtLocation(write.name);
          for (const declaration of property?.declarations ?? []) {
            if (ts.isSetAccessorDeclaration(declaration)) addBody(declaration);
          }
        }
        collectRootSetters(write.expression, key);
      }
      return bodies.some((body) => setterBodyAddsAttribute(body));
    };


    const writtenSpread = (expression: import('typescript').Expression): import('typescript').Node | undefined => {
      // The member chains of the spread value per root: `{...box.attrs}` records
      // box -> [['attrs']]; a conditional spread records every branch's chain.
      const chainsBySymbol = new Map<import('typescript').Symbol, (string | undefined)[][]>();
      const collectChains = (expr: import('typescript').Expression, depth: number): void => {
        if (depth > 6) return;
        const node = unwrapped(ts, expr);
        if (ts.isIdentifier(node)) {
          const symbol = canonical(checker.getSymbolAtLocation(node));
          if (symbol) {
            const list = chainsBySymbol.get(symbol) ?? [];
            list.push([]);
            chainsBySymbol.set(symbol, list);
          }
          return;
        }
        if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
          let root: import('typescript').Expression = node;
          while (ts.isPropertyAccessExpression(root) || ts.isElementAccessExpression(root)) {
            root = unwrapped(ts, root.expression);
          }
          if (ts.isIdentifier(root)) {
            const symbol = canonical(checker.getSymbolAtLocation(root));
            if (symbol) {
              const list = chainsBySymbol.get(symbol) ?? [];
              list.push(memberChain(node));
              chainsBySymbol.set(symbol, list);
            }
          }
          return;
        }
        if (ts.isConditionalExpression(node)) {
          collectChains(node.whenTrue, depth + 1);
          collectChains(node.whenFalse, depth + 1);
          return;
        }
        if (ts.isBinaryExpression(node)) {
          const kind = node.operatorToken.kind;
          if (kind === ts.SyntaxKind.CommaToken) return collectChains(node.right, depth + 1);
          if (
            kind === ts.SyntaxKind.AmpersandAmpersandToken ||
            kind === ts.SyntaxKind.BarBarToken ||
            kind === ts.SyntaxKind.QuestionQuestionToken
          ) {
            collectChains(node.left, depth + 1);
            collectChains(node.right, depth + 1);
          }
        }
      };
      collectChains(expression, 0);
      for (const [symbol, chains] of chainsBySymbol) {
        const declaration = symbol.valueDeclaration;
        if (declaration && ts.isVariableDeclaration(declaration)) {
          // Only a write that can add the policed attribute (or replace the
          // spread object) matters: a statically named key that is not the
          // attribute (`attrs.title = 'updated'`) cannot, so the spread stays
          // provable.
          const found = mutationTracker.mutationOf(symbol, declaration, {
            // `chain` is the write's member chain relative to the matched
            // spread object (a keyed mutator's key is its last element).
            keyIsSafe: (key, write, chain) => {
              // The name is not the effect: a setter for `title` can write the
              // policed attribute itself, so check what the write actually runs.
              if (key !== undefined && !isPolicedName(key) && writeRunsAttributeSetter(write, key)) return false;
              let related = false;
              for (const spreadChain of chains) {
                // The write replaces the spread value or a container of it.
                if (chainIsPrefix(chain, spreadChain)) return false;
                // The write goes into the spread object: only its first
                // diverging member decides.
                if (spreadChain.length < chain.length && chainIsPrefix(spreadChain, chain)) {
                  related = true;
                  const diverging = chain[spreadChain.length];
                  if (diverging === undefined || isPolicedName(diverging)) return false;
                }
              }
              if (related) return true;
              return key !== undefined && !isPolicedName(key);
            },
          });
          if (found) return found;
        }
      }
      return undefined;
    };

    /** `export const x` - a declaration with the export modifier. */
    const isExportedDeclaration = (declaration: import('typescript').VariableDeclaration): boolean => {
      const statement = declaration.parent.parent;
      if (!ts.isVariableStatement(statement) || !ts.canHaveModifiers(statement)) return false;
      return (ts.getModifiers(statement) ?? []).some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);
    };

    /**
     * An entry module's exported declaration is the library's public surface. A
     * Vite library build has no consumer code to keep it alive, so the analysis
     * used to delete `export const version` / `export default defaults` and ship
     * an empty package.
     */
    const isEntryExport = (file: string, declaration: import('typescript').VariableDeclaration): boolean =>
      entryFiles.has(pathKey(file)) && isExportedDeclaration(declaration);

    /**
     * What the package publishes, re-export chains followed.
     *
     * A library entry's public surface is whatever `import { x } from 'pkg'`
     * resolves to, which is not the same set as "declarations carrying an export
     * modifier": a value can be exported later (`const title = ...; export
     * { title }`) or re-exported from another module (`export { title } from
     * './config'`). Deleting either shape shipped a package without its API, so
     * the entry's own export table decides, not the modifier.
     */
    const entryPublicSymbols: Set<import('typescript').Symbol> = (() => {
      const symbols = new Set<import('typescript').Symbol>();
      for (const entry of entryFiles) {
        const source = sources.get(entry) ?? program.getSourceFile(entry);
        const moduleSymbol = source ? checker.getSymbolAtLocation(source) : undefined;
        if (!moduleSymbol) continue;
        for (const exported of checker.getExportsOfModule(moduleSymbol)) {
          symbols.add(exported);
          symbols.add(canonical(exported) ?? exported);
        }
      }
      return symbols;
    })();

    /** True when the declaration is part of what the package publishes. */
    const isPublicDeclaration = (declaration: import('typescript').VariableDeclaration): boolean => {
      if (isEntryExport(declaration.getSourceFile().fileName, declaration)) return true;
      if (!ts.isIdentifier(declaration.name)) return false;
      const symbol = checker.getSymbolAtLocation(declaration.name);
      if (!symbol) return false;
      return entryPublicSymbols.has(symbol) || entryPublicSymbols.has(canonical(symbol) ?? symbol);
    };

    // Pass A: JSX stamps (testIdProps spreads, testIdValue bindings, raw attrs).
    for (const [file, source] of sources) {
      const visit = (node: import('typescript').Node): void => {
        if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
          for (const attr of node.attributes.properties) {
            if (ts.isJsxAttribute(attr)) {
              const init = attr.initializer;
              // A supported binding is recognised before the raw-attribute rule:
              // `data-testid={testIdValue(id)}` names the policed attribute but is
              // the allowed form, not a violation.
              if (init && ts.isJsxExpression(init) && init.expression) {
                const expr = unwrapped(ts, init.expression);
                if (ts.isCallExpression(expr) && resolveHelper(expr.expression) === 'testIdValue') {
                  if (!isPolicedName(attr.name.getText(source))) {
                    errors.push({ file, pos: attr.getStart(source), message: `UNSAFE_STAMP: testIdValue must be bound to "${attribute}"` });
                    continue;
                  }
                  if (expr.arguments.length !== 1) {
                    errors.push({ file, pos: attr.getStart(source), message: 'UNSAFE_STAMP: testIdValue takes exactly one argument' });
                    continue;
                  }
                  // The binding deletes its argument exactly like the spread form,
                  // so it owes the same proof: `data-testid={testIdValue(bump())}`
                  // must not lose the call silently.
                  const verdict = proveStampArgument(expr.arguments[0]);
                  if (!verdict.ok) {
                    errors.push({ file, pos: verdict.node.getStart(source), message: `SIDE_EFFECT: ${verdict.reason}` });
                    continue;
                  }
                  // The whole attribute is deleted, so every reference inside it is
                  // consumed: a binding kept "live" by a removed stamp survives as an
                  // unused import, and the next compile step drops its module.
                  consumed(file).push([attr.getStart(source), attr.getEnd()]);
                  edits(file).push({ start: attr.getStart(source), end: attr.getEnd() });
                  continue;
                }
              }
              if (isPolicedName(attr.name.getText(source))) {
                errors.push({ file, pos: attr.getStart(source), message: `RAW_ATTRIBUTE: raw ${attribute} attribute is not allowed in a strict build; use {...testIdProps(id)}` });
                continue;
              }
              continue;
            }
            if (!ts.isJsxSpreadAttribute(attr)) continue;
            const spread = unwrapped(ts, attr.expression);
            const isStamp = ts.isCallExpression(spread) && resolveHelper(spread.expression) === 'testIdProps';
            // Every other spread is a possible raw attribute: an inline literal, a
            // computed but statically known key (`{['data-testid']: x}`), a nested
            // spread, or a const-bound local object (`{...attrs}`). What cannot be
            // read statically is caught by the artifact scan (`RETAINED_ATTRIBUTE`).
            if (!isStamp) {
              const scan = scanSpread(spread);
              for (const site of scan.raw) {
                errors.push({
                  file,
                  pos: site.getStart(source),
                  message: `RAW_ATTRIBUTE: ${attribute} inside a JSX spread is not allowed in a strict build; use {...testIdProps(id)}`,
                });
              }
              // An object literal with a key the build cannot read could carry the
              // attribute past every static rule, and a name computed at runtime
              // also escapes the artifact scan: refuse the shape, keep the property
              // forwarding that has no literal to inspect.
              if (!scan.raw.length) {
                if (scan.unknown) {
                  errors.push({
                    file,
                    pos: scan.unknown.getStart(source),
                    message: `RAW_ATTRIBUTE: the key of "${scan.unknown.getText(source)}" is computed at runtime, so a strict build cannot exclude ${attribute} from this spread; pass a statically named object or {...testIdProps(id)}`,
                  });
                } else {
                  // A local binding the program can write: its initialiser is not
                  // evidence of what the element renders.
                  const mutable = reassignableSpread(spread);
                  if (mutable) {
                    errors.push({
                      file,
                      pos: mutable.getStart(source),
                      message: `RAW_ATTRIBUTE: "${mutable.getText(source)}" can be reassigned before the element renders, so a strict build cannot exclude ${attribute} from this spread; use a const object or {...testIdProps(id)}`,
                    });
                  } else {
                    // A const object written after its declaration (`attrs[key] = v`,
                    // through an alias too): the literal scanned above is not what the
                    // element receives.
                    const written = writtenSpread(spread);
                    if (written) {
                      errors.push({
                        file,
                        pos: written.getStart(source),
                        message: `RAW_ATTRIBUTE: "${written.getText(source)}" writes into an object this spread reads after its declaration, so a strict build cannot exclude ${attribute} from it; build the object whole or use {...testIdProps(id)}`,
                      });
                    }
                  }
                }
              }
              continue;
            }
            const [idArg, attrArg, ...extra] = spread.arguments;
            if (extra.length || !idArg) {
              errors.push({ file, pos: attr.getStart(source), message: 'UNSAFE_STAMP: testIdProps takes one ID and an optional attribute name' });
              continue;
            }
            if (attrArg) {
              const lit = unwrapped(ts, attrArg);
              if (!ts.isStringLiteralLike(lit) || lit.text !== attribute) {
                errors.push({ file, pos: attr.getStart(source), message: `UNSAFE_STAMP: stamp attribute must be "${attribute}"` });
                continue;
              }
            }
            if (!attrArg && attribute !== 'data-testid') {
              // The runtime default is data-testid, which the configured attribute
              // no longer matches: the E2E lane would look for an attribute that
              // the stamp never emits.
              errors.push({
                file,
                pos: attr.getStart(source),
                message: `UNSAFE_STAMP: the stamp omits the attribute name and would emit "data-testid" while the plugin polices "${attribute}"; pass "${attribute}" explicitly`,
              });
              continue;
            }
            // Deleting the stamp deletes its argument: prove that is safe.
            const verdict = proveStampArgument(idArg);
            if (!verdict.ok) {
              // The attribute is still a stamp, so the declarations it reads are
              // not business code: claiming both would bury the real diagnostic.
              consumed(file).push([attr.getStart(source), attr.getEnd()]);
              errors.push({ file, pos: verdict.node.getStart(source), message: `SIDE_EFFECT: ${verdict.reason}` });
              continue;
            }
            // Cover the whole attribute: the stamp call names helpers and registry
            // roots outside its argument, and a reference left "live" there keeps
            // the module in the graph after the attribute is gone.
            consumed(file).push([attr.getStart(source), attr.getEnd()]);
            edits(file).push({ start: attr.getStart(source), end: attr.getEnd() });
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }

    /**
     * True when a declaration exists only to feed stamps, so every read of it is
     * removed with them. `const heroId = hero('w1')` is the hoist the docs
     * recommend; without this check the call reads as a live use of the factory
     * declaration and the build refuses a correct pattern.
     */
    const isStampOnlyDeclarator = (declaration: import('typescript').VariableDeclaration): boolean => {
      if (!ts.isIdentifier(declaration.name) || !declaration.initializer) return false;
      const symbol = canonical(checker.getSymbolAtLocation(declaration.name));
      if (!symbol) return false;
      return findReferences(symbol, true)
        .filter((ref) => ref.node !== declaration.name)
        .every((ref) => classifyReference(ref, declaration.name) !== 'runtime');
    };

    /** The nearest enclosing declarator, if the reference sits inside one. */
    const enclosedByStampOnlyDeclarator = (node: import('typescript').Node): boolean => {
      for (
        let current: import('typescript').Node | undefined = node.parent;
        current && !ts.isStatement(current);
        current = current.parent
      ) {
        if (ts.isVariableDeclaration(current)) return isStampOnlyDeclarator(current);
      }
      return false;
    };

    // Pass B: defineTestId / defineTestIdScope declarations — remove only when
    // every program-wide reference is consumed by a stamp, an import/export
    // specifier of the same symbol, or another removed declaration.
    for (const [file, source] of sources) {
      const visit = (node: import('typescript').Node): void => {
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
          const init = unwrapped(ts, node.initializer);
          if (ts.isCallExpression(init) && !init.questionDotToken) {
            const helper = resolveHelper(init.expression);
            if (helper === 'defineTestId' || helper === 'defineTestIdScope') {
              const symbol = canonical(checker.getSymbolAtLocation(node.name));
              if (symbol) {
                let safe = true;
                for (const ref of findReferences(symbol, true)) {
                  const kind = classifyReference(ref, node.name);
                  if (kind !== 'runtime') continue;
                  // A factory call hoisted into a const that only stamps read is
                  // not business code: the const goes with the stamps.
                  if (enclosedByStampOnlyDeclarator(ref.node)) continue;
                  errors.push({
                    file: ref.file,
                    pos: ref.node.getStart(ref.source),
                    message: `TESTID_IN_BUSINESS_CODE: "${ref.node.getText(ref.source)}" is used outside a test ID stamp; keep the use and restructure, or drop it`,
                  });
                  safe = false;
                }
                if (safe && !isPublicDeclaration(node as import('typescript').VariableDeclaration)) {
                  removedSymbols.add(symbol);
                  recordRemovedName(file, node.name.text);
                  const statement = node.parent.parent;
                  if (ts.isVariableStatement(statement)) {
                    // Declarators are one comma-separated list, so the edit depends
                    // on what else leaves: two stamp-only declarations in one
                    // statement used to be removed one by one and left `const` glued
                    // to the next statement. Decisions are collected per statement
                    // and applied once every pass has seen all of them.
                    pendingDeclarator(file, statement, node as import('typescript').VariableDeclaration);
                  } else {
                    removedRanges(file).push([node.getStart(source), node.getEnd()]);
                    consumed(file).push([node.getStart(source), Math.min(node.getEnd() + 1, source.text.length)]);
                    edits(file).push({ start: node.getStart(source), end: Math.min(node.getEnd() + 1, source.text.length) });
                  }
                }
              }
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
    // One statement, one decision: either every declarator leaves and the
    // statement goes with them, or the survivors keep a valid list. Applied after
    // both passes: a statement can lose one declarator to the `defineTestId` pass
    // and another to the stamp-only pass.

    /** A write anywhere inside an expression: the effect that cannot survive. */
    const writesInside = (node: import('typescript').Node): boolean => {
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
        if (!found && writesInside(child)) found = true;
      });
      return found;
    };

    // Pass B2: a local const that only deleted stamps read is stamp-only itself.
    // `const key = keys.items.row('BTC', 42)` otherwise keeps the generated
    // registry in the module graph even though nothing surviving reads the value.
    const removeStampOnlyConsts = (): boolean => {
      let changed = false;
      for (const [file, source] of sources) {
        if (changed) break;
        const visit = (node: import('typescript').Node): void => {
          if (changed) return;
          if (!ts.isVariableDeclaration(node) || !ts.isIdentifier(node.name) || !node.initializer) {
            ts.forEachChild(node, visit);
            return;
          }
          const symbol = canonical(checker.getSymbolAtLocation(node.name));
          if (!symbol || removedSymbols.has(symbol)) {
            ts.forEachChild(node, visit);
            return;
          }
          const initializer = unwrapped(ts, node.initializer);
          // A binding can leave with its stamps only when its value IS a test ID
          // and nothing else: a generated registry projection, a read from a
          // hand-written registry, plain data, or a pure builder call. Anything
          // else - a call to user code, a computed value - keeps its place,
          // because deleting it could drop an effect the app depends on.
          const fromRegistry =
            isGeneratedRegistryRoot(initializer) ||
            chainRootsAtHandwrittenRegistry(initializer) ||
            isHandwrittenRegistry(symbol);
          // Origin does not prove safety: `keys.items.row(label += ' x')` comes from
          // the registry and still writes. Removal always owes the proof.
          const verdict = proveStampArgument(initializer);
          const deletable = verdict.ok;
          const helper = ts.isCallExpression(initializer) ? resolveHelper(initializer.expression) : undefined;
          // A builder call produces a test ID value; a literal or a read does not.
          const builderCall =
            helper === 'sid' || helper === 'factory' || helper === 'bareFactory' || helper === 'unsafeId' || helper === 'ns';
          const carriesTestId = fromRegistry || builderCall;
          if (!deletable) {
            // If the deleted stamps are this binding's only readers, the bundler
            // drops the declaration and its effect with them. Refuse the pattern
            // instead of trusting that tree-shaking to keep the behaviour.
            const others = findReferences(symbol, true).filter((ref) => ref.node !== node.name);
            const onlyStamps =
              others.length > 0 && others.every((ref) => classifyReference(ref, node.name) !== 'runtime');
            // Only a write is guaranteed to disappear with the declaration: a
            // function member or an unprovable read has no effect to lose, and the
            // bundler keeps a call it cannot prove pure.
            // One actionable failure per file: when a stamp in this file already
            // failed, the declaration it reads is not a second problem, and the
            // extra diagnostic buries the coordinates of the real one.
            const alreadyReported = errors.some((error) => error.file === file);
            if (!alreadyReported && onlyStamps && writesInside(initializer)) {
              errors.push({
                file,
                pos: verdict.ok ? node.getStart(source) : verdict.node.getStart(source),
                // The declaration is already at the top, so "move it before the
                // element" is not the fix: the write and the read are one
                // expression and have to be split.
                message: `SIDE_EFFECT: "${node.name.getText(source)}" is initialised by an expression that writes, and the deleted stamps were its only readers, so the write would leave the bundle; split the write from the read - run the assignment as its own statement, then read the value (label += ' After'; const key = label) - so the write survives the removed stamp`,
              });
            }
            ts.forEachChild(node, visit);
            return;
          }
          const refs = findReferences(symbol, true).filter((ref) => ref.node !== node.name);
          // Only a declaration that deleted stamps actually read may leave with
          // them. A declaration nothing reads is not ours to delete: that is how
          // a library entry lost its public `version` and `defaults`, and how a
          // plain data object disappeared from a build with no stamps in it.
          if (!refs.length) {
            ts.forEachChild(node, visit);
            return;
          }
          if (isPublicDeclaration(node)) {
            ts.forEachChild(node, visit);
            return;
          }
          const blocking = refs.filter((ref) => classifyReference(ref, node.name) === 'runtime');
          if (blocking.length) {
            // Only a binding that *carries* a test ID turns a surviving read into
            // business code: plain data (`const label = 'Before'`) that happens to
            // feed a stamp is the app's own value. The registry object itself
            // stays quiet too - the declaration it feeds reports the usage.
            if (carriesTestId && !isHandwrittenRegistry(symbol)) {
              for (const ref of blocking) {
                errors.push({
                  file: ref.file,
                  pos: ref.node.getStart(ref.source),
                  message: `TESTID_IN_BUSINESS_CODE: "${ref.node.getText(ref.source)}" is used outside a test ID stamp; keep the use and restructure, or drop it`,
                });
              }
            }
            ts.forEachChild(node, visit);
            return;
          }
          removedSymbols.add(symbol);
          recordRemovedName(file, node.name.text);
          const statement = node.parent.parent;
          if (ts.isVariableStatement(statement)) {
            // The list decides, not this declarator: it may be the last survivor
            // of a statement another pass already emptied.
            pendingDeclarator(file, statement, node);
          }
          changed = true;
        };
        visit(source);
      }
      return changed;
    };
    while (removeStampOnlyConsts()) {
      // one removal per sweep keeps the recorded ranges valid
    }
    applyDeclaratorRemovals();

    // Pass C: drop import/export specifiers that are dead (aliased to a removed
    // declaration) or left without references, then empty clauses.
    for (const [file, source] of sources) {
      const visit = (node: import('typescript').Node): void => {
        const removeSpecifier = (
          elements: readonly import('typescript').Node[],
          spec: import('typescript').ImportSpecifier | import('typescript').ExportSpecifier,
        ): void => {
          const [start, end] = listElementRange(source, elements, elements.indexOf(spec));
          edits(file).push({ start, end });
        };
        if (ts.isImportDeclaration(node) && node.importClause && !node.importClause.isTypeOnly) {
          const clause = node.importClause;
          const bindings = clause.namedBindings;
          if (bindings && ts.isNamedImports(bindings)) {
            const removed: import('typescript').ImportSpecifier[] = [];
            for (const spec of bindings.elements) {
              if (spec.isTypeOnly) continue;
              const sym = checker.getSymbolAtLocation(spec.name);
              if (!sym) continue;
              if (removedSymbols.has(canonical(sym) ?? sym)) {
                removed.push(spec);
                continue;
              }
              // Liveness is about this binding only, so it must NOT canonicalize:
              // another file's use of the same target does not keep it alive.
              const live = findReferences(sym, false).some((ref) => {
                if (ref.node === spec.name) return false;
                const pos = ref.node.getStart(ref.source);
                return !inRanges(consumedByFile.get(ref.file) ?? [], pos);
              });
              if (!live) removed.push(spec);
            }
            if (!clause.name && removed.length === bindings.elements.length) {
              const specifier = node.moduleSpecifier;
              const moduleName = ts.isStringLiteralLike(specifier) ? specifier.text : undefined;
              // Dropping the statement is only safe when the module provably has
              // no side effects; otherwise its evaluation is kept in place.
              if (moduleName && !isEffectFreeModule(moduleName, file)) {
                edits(file).push({
                  start: node.getStart(source),
                  end: node.getEnd(),
                  replacement: `import '${moduleName}';`,
                });
              } else {
                edits(file).push({ start: node.getStart(source), end: node.getEnd() });
              }
              for (const spec of removed) recordRemovedName(file, spec.name.text);
            } else {
              for (const spec of removed) {
                removeSpecifier(bindings.elements, spec);
                recordRemovedName(file, spec.name.text);
              }
            }
          }
        }
        if (ts.isExportDeclaration(node) && node.exportClause && ts.isNamedExports(node.exportClause)) {
          const clause = node.exportClause;
          // A re-export of a removed declaration names something that no longer
          // exists, so it has to go with it - whether it is local or from a module.
          const removed: import('typescript').ExportSpecifier[] = [];
          const publishesHere = entryFiles.has(pathKey(file));
          for (const spec of clause.elements) {
            const sym = checker.getSymbolAtLocation(spec.name);
            if (!sym) continue;
            const target = canonical(sym) ?? sym;
            if (publishesHere && entryPublicSymbols.has(target)) continue;
            if (removedSymbols.has(target)) removed.push(spec);
          }
          if (removed.length === clause.elements.length && removed.length > 0) {
            const specifier = node.moduleSpecifier;
            const moduleName = specifier && ts.isStringLiteralLike(specifier) ? specifier.text : undefined;
            if (moduleName && !isEffectFreeModule(moduleName, file)) {
              edits(file).push({
                start: node.getStart(source),
                end: node.getEnd(),
                replacement: `export {} from '${moduleName}';`,
              });
            } else {
              edits(file).push({ start: node.getStart(source), end: node.getEnd() });
            }
            for (const spec of removed) recordRemovedName(file, spec.name.text);
          } else {
            for (const spec of removed) {
              removeSpecifier(clause.elements, spec);
              recordRemovedName(file, spec.name.text);
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }

    // Apply edits per file, then verify the rewritten text: a name removed from a
    // file must not survive in it.
    for (const [file, source] of sources) {
      const fileEdits = editsByFile.get(file) ?? [];
      let code: string | null = null;
      if (fileEdits.length) {
        const sorted = [...fileEdits].sort((a, b) => b.start - a.start);
        let out = source.text;
        for (const edit of sorted) out = out.slice(0, edit.start) + (edit.replacement ?? '') + out.slice(edit.end);
        code = out;
        const rel = relative(root, file).split('\\').join('/');
        const removed = removedNamesByFile.get(file) ?? new Set<string>();
        // The net guards a build that would otherwise ship: once this file already
        // fails its own rule, its half-rewritten text is expected to still name the
        // declarations, and a `DANGLING_REFERENCE` on top buries the real diagnostic.
        const failed = errors.some((error) => error.file === file);
        for (const dangling of failed ? [] : findDanglingReferences(ts, removed, file, out)) {
          errors.push({
            file,
            pos: 0,
            loc: `${rel}:${dangling.line}:${dangling.character}`,
            message: danglingDiagnostic(dangling),
          });
        }
      }
      results.set(file, { code, errors: errors.filter((e) => e.file === file) });
    }
    for (const error of errors) {
      const existing = results.get(error.file);
      if (existing) existing.errors.push(error);
      else results.set(error.file, { code: null, errors: [error] });
    }
    businessTokens = new Set<string>();
    for (const [file, source] of sources) {
      const ranges = [
        ...(removedDeclRangesByFile.get(file) ?? []),
        ...(consumedByFile.get(file) ?? []),
      ];
      const visitLiterals = (node: import('typescript').Node): void => {
        if (ts.isStringLiteralLike(node) && !inRanges(ranges, node.getStart(source))) {
          for (const token of scanTokens.keys()) {
            if (node.text === token || node.text.startsWith(`${token}-`)) businessTokens.add(token);
          }
        }
        ts.forEachChild(node, visitLiterals);
      };
      visitLiterals(source);
    }

    // Any file with errors fails the build as a whole.
    const allErrors = [...new Set(errors.map((e) => `${e.loc ?? locOf(e.file, e.pos)} ${e.message}`))];
    if (allErrors.length) {
      const err = new Error(
        `[playwright-elements/testids] strict build failed:\n${allErrors.map((m) => `  ${m}`).join('\n')}`,
      );
      (err as { __testidsStrict?: boolean }).__testidsStrict = true;
      throw err;
    }
  };

  /**
   * Last line of defence: whatever path kept a test ID in the graph - a module
   * shape the walk cannot prove, a plugin ordering surprise - the emitted chunk
   * is checked against the IDs the analysis planned to remove. The match must be
   * a quoted literal, so minifier tables, base64 inline maps and bare prefixes in
   * unrelated text cannot produce a hit.
   */
  /**
   * The policed attribute NAME must not reach a chunk either: a spread the
   * analysis could not read (an imported object, a parameter) carries it past
   * every static rule. The name is known, so the artifact is the place to refuse it.
   */
  /**
   * The policed attribute inside an HTML string literal of a chunk. The quoted
   * needles below match a bare attribute name; a module that writes markup
   * (`el.innerHTML += '<p data-testid="x">'`) carries the name inside a longer
   * string, where they do not match — so every string literal is read as HTML.
   * A plain text mention is not a tag and does not match.
   */
  const htmlAttrInStringLiterals = (code: string, name: string): boolean => {
    for (const match of code.matchAll(/'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"|`((?:[^`\\]|\\.)*)`/gs)) {
      const text = match[1] ?? match[2] ?? match[3] ?? '';
      if (findHtmlAttribute(text, name) !== undefined) return true;
    }
    return false;
  };

  const retainedAttribute = (bundle: Record<string, unknown>): string[] => {
    const hits: string[] = [];
    for (const [fileName, item] of Object.entries(bundle)) {
      if (fileName.endsWith('.map')) continue;
      const chunk = item as { code?: unknown; source?: unknown };
      // HTML is an asset, not a chunk: `data-testid="legacy"` written in the
      // index.html entry ships verbatim unless emitted assets are checked too.
      // Rollup hands text over as a string and binary as bytes: decode both.
      const raw = chunk.source;
      const asset =
        typeof raw === 'string' ? raw : raw instanceof Uint8Array ? new TextDecoder().decode(raw) : undefined;
      if (asset !== undefined && !/\.(?:js|mjs|cjs|css)$/.test(fileName)) {
        // HTML is read as HTML - names are case-insensitive and a comment is not
        // an attribute; any other text asset only has to spell the name.
        const spelled = /\.html?$/i.test(fileName)
          ? findHtmlAttribute(asset, attribute) !== undefined
          : new RegExp(`(?:^|[\\s"'])${attribute}(?:[=\\s"'>])`, 'i').test(asset);
        if (spelled) {
          hits.push(
            `  RETAINED_ATTRIBUTE: "${attribute}" reaches ${fileName}; an HTML entry or an emitted asset carries the attribute name, and a strict build serves no test attributes`,
          );
        }
        continue;
      }
      const text = typeof chunk.code === 'string' ? chunk.code : undefined;
      if (!text) continue;
      const needles = [`'${attribute}'`, `"${attribute}"`, '`' + attribute + '`'];
      const named = needles.some((needle) => text.includes(needle));
      // The name can also sit inside an HTML string the module writes.
      const inHtmlString = !named && htmlAttrInStringLiterals(text, attribute);
      if (named || inHtmlString) {
        hits.push(
          `  RETAINED_ATTRIBUTE: "${attribute}" reaches ${fileName}; ` +
            (inHtmlString
              ? 'an HTML string written by a module carries the attribute name, and a strict build serves no test attributes'
              : 'a raw attribute arrived through a spread the analysis could not read. Use {...testIdProps(id)}, or set `verify: \'off\'` when your own code legitimately names the attribute'),
        );
      }
    }
    return hits;
  };

  /**
   * Vite copies `public/` into the output directory verbatim and after
   * `generateBundle`, so an HTML file there never reaches the bundle asset
   * scan - yet the browser serves it with the attribute written in it. The
   * public directory itself is scanned instead, with source coordinates.
   */
  const scanPublicHtml = (): void => {
    const configured = resolvedConfig?.publicDir;
    // `copyPublicDir: false` means Vite copies nothing, so there is nothing to scan.
    if (resolvedConfig?.build?.copyPublicDir === false) return;
    const dir = configured === false ? undefined : configured ?? join(root, 'public');
    if (!dir || !existsSync(dir)) return;
    const hits: string[] = [];
    const seenReal = new Set<string>();
    const walk = (current: string): void => {
      let entries;
      try {
        entries = readdirSync(current, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = join(current, entry.name);
        // statSync follows symlinks: Vite copies a symlinked directory or file
        // into the output, while Dirent.isDirectory()/isFile() would skip both.
        let stat;
        try {
          stat = statSync(full);
        } catch {
          continue;
        }
        if (stat.isDirectory()) {
          let real;
          try {
            real = realpathSync(full);
          } catch {
            continue;
          }
          if (seenReal.has(real)) continue;
          seenReal.add(real);
          walk(full);
          continue;
        }
        if (!stat.isFile()) continue;
        // SVG is copied verbatim too and served as image/svg+xml, so the same
        // production contract applies to it.
        if (!/\.(?:html?|svg)$/i.test(entry.name)) continue;
        const text = readFileSync(full, 'utf8');
        const found = findHtmlAttribute(text, attribute);
        if (!found) continue;
        const before = text.slice(0, found.index);
        const line = before.split('\n').length;
        const column = found.index - before.lastIndexOf('\n');
        const rel = relative(root, full).split('\\').join('/');
        hits.push(
          `  ${rel}:${line}:${column} RETAINED_ATTRIBUTE: "${found.spelling}" is written in a public file Vite copies verbatim, and a strict build serves no test attributes; remove it there, or set it from a stamp that the build strips`,
        );
      }
    };
    walk(dir);
    if (hits.length) {
      const err = new Error(`[playwright-elements/testids] strict build failed:\n${hits.join('\n')}`);
      (err as { __testidsStrict?: boolean }).__testidsStrict = true;
      throw err;
    }
  };

  const retainedIds = (bundle: Record<string, unknown>): string[] => {
    const hits: string[] = [];
    for (const [fileName, item] of Object.entries(bundle)) {
      if (fileName.endsWith('.map')) continue;
      const chunk = item as { code?: unknown; source?: unknown };
      const text = typeof chunk.code === 'string' ? chunk.code : typeof chunk.source === 'string' ? chunk.source : undefined;
      if (!text) continue;
      for (const [token, meta] of scanTokens) {
        // A value the application also uses as data is not evidence of residue.
        if (businessTokens.has(token)) continue;
        const needles = [`'${token}'`, `"${token}"`, '`' + token + '`'];
        if (meta.kind === 'prefix') needles.push(`'${token}-`, `"${token}-`, '`' + token + '-');
        if (needles.some((needle) => text.includes(needle))) {
          hits.push(`  RETAINED_TEST_ID: "${token}" (declared at ${meta.at}) survives in ${fileName}`);
        }
      }
    }
    return hits;
  };

  return {
    name: 'playwright-elements-testids',
    enforce: 'pre',
    apply(_config, env) {
      if (!strict) return false;
      const pe = process.env.PE_TESTIDS;
      if (pe === 'off') return true;
      if (pe === 'on') return false;
      return env.command === 'build';
    },
    configResolved(config) {
      // Canonical, realpathed form: `relative(root, file)` in diagnostics must
      // agree with the pathKey'd module ids on every OS (8.3 names on Windows).
      root = pathKey(config.root);
      resolvedConfig = config;
    },
    /**
     * The HTML entry is not a module: nothing in it can be rewritten, so an
     * attribute written there ships verbatim into the built page. Vite emits the
     * HTML after `generateBundle` (so an asset scan never sees it), and this hook
     * is the one place the source is available with coordinates.
     */
    transformIndexHtml(html: string) {
      if (!strict || !verifyArtifacts) return html;
      const found = findHtmlAttribute(html, attribute);
      if (!found) return html;
      const before = html.slice(0, found.index);
      const line = before.split('\n').length;
      const column = found.index - before.lastIndexOf('\n');
      const error = new Error(
        `[playwright-elements/testids] strict build failed:\n  index.html:${line}:${column} RETAINED_ATTRIBUTE: "${found.spelling}" is written in the HTML entry, and a strict build serves no test attributes; remove it there, or set it from a stamp that the build strips`,
      );
      (error as { __testidsStrict?: boolean }).__testidsStrict = true;
      throw error;
    },
    async buildStart() {
      lastBundles.clear();
      await analyzeAll(root);
      if (strict && verifyArtifacts) scanPublicHtml();
    },
    /**
     * The plan must reflect the file as it is now. In dev a module changes
     * between requests while `buildStart` already ran, and returning the startup
     * plan handed Vite the old text; the on-disk content decides instead.
     */
    async transform(_code, id) {
      const file = pathKey(id.split('?')[0]);
      if (!SOURCE_RE.test(file) || /\.d\.[cm]?ts$/.test(file)) return null;
      if (file.includes('node_modules')) return null;
      if (existsSync(file) && analyzedText.get(file) !== readFileSync(file, 'utf8')) {
        await analyzeAll(root);
      }
      const result = results.get(file);
      if (!result || result.code === null) return null;
      return { code: result.code, map: null };
    },
    /**
     * Every module Vite really built must have been analysed. A module the import
     * walk cannot see (a glob import, a generated specifier) would otherwise ship
     * untransformed, so the strict build fails instead.
     */
    buildEnd() {
      if (!strict || typeof this.getModuleIds !== 'function') return;
      const orphans = new Set<string>();
      for (const id of this.getModuleIds()) {
        const file = pathKey(id.split('?')[0]);
        if (!SOURCE_RE.test(file) || /\.d\.[cm]?ts$/.test(file) || file.includes('node_modules')) continue;
        // Only the application's own modules are this plugin's responsibility: a
        // dependency resolved outside the Vite root (a workspace link, a hoisted
        // package) is bundled by design and is never rewritten.
        const rel = relative(root, file);
        if (!rel || rel.startsWith('..') || isAbsolute(rel)) continue;
        if (!existsSync(file) || analyzedFiles.has(file)) continue;
        orphans.add(rel.split('\\').join('/'));
      }
      if (orphans.size) {
        this.error(
          `[playwright-elements/testids] UNANALYZED_MODULE: strict build bundled modules the analysis could not read: ${[...orphans].sort().join(', ')}. ` +
            'The walk follows static imports, import.meta.glob and template or concatenated import() with a ' +
            'static directory prefix. A file normally gets here through a query import (`?raw`, `?url`, ' +
            '`?inline`), whose source ships verbatim and cannot be stripped, or through an import another ' +
            'build step injected. Import the module normally, or drop the query.',
        );
      }
    },
    // `order: 'post'` runs this after vite:build-html's own generateBundle, so
    // the bundle already holds the FINAL HTML assets - every transformIndexHtml
    // hook, including another plugin's `order: 'post'`, has been applied. That
    // is the only place the final page exists when the build runs with
    // `build.write: false` (nothing is written to disk), and the in-memory asset
    // is scanned here; writeBundle below re-checks the file on disk as a backstop.
    generateBundle: {
      order: 'post' as const,
      handler(_options: unknown, bundle: Record<string, unknown>) {
        lastBundles.add(bundle);
        // Never leak removed source text or identifier names through source maps.
        for (const item of Object.values(bundle)) {
          const chunk = item as { map?: MapLike | null };
          if (chunk && chunk.map) applyMapSanitizing(chunk.map);
        }
        if (!strict || !verifyArtifacts) return;
        const hits = [...retainedAttribute(bundle), ...retainedIds(bundle)];
        if (hits.length) {
          this.error(
            `[playwright-elements/testids] strict build failed:\n${hits.join('\n')}\n  ` +
              'A test ID reached the artifact although the analysis planned to remove it. Reach the module ' +
              'through a static import (the walk cannot prove a computed one), or set `verify: \'off\'` when ' +
              'your own data legitimately contains the same literal.',
          );
        }
      },
    },
    writeBundle(this: HookContext, options, bundle) {
      // rolldown-vite may re-attach sourcesContent after generateBundle, so
      // sanitize what actually landed on disk as the reliable last step - in a
      // separate `.map` file and inside an inline `sourceMappingURL` alike.
      const dir = options.dir ?? join(root, 'dist');
      // The final HTML on disk is the contract: a `transformIndexHtml` hook
      // with `order: 'post'` (ours or another plugin's) can rewrite the page
      // after every earlier hook ran, so the emitted file is scanned here too.
      const htmlHits: string[] = [];
      for (const item of Object.values(bundle)) {
        const chunk = item as { fileName?: string };
        if (!chunk.fileName || !/\.html?$/i.test(chunk.fileName)) continue;
        const written = join(dir, chunk.fileName);
        if (!existsSync(written)) continue;
        const text = readFileSync(written, 'utf8');
        const found = strict && verifyArtifacts ? findHtmlAttribute(text, attribute) : undefined;
        if (!found) continue;
        const before = text.slice(0, found.index);
        const line = before.split('\n').length;
        const column = found.index - before.lastIndexOf('\n');
        htmlHits.push(
          `  ${chunk.fileName}:${line}:${column} RETAINED_ATTRIBUTE: "${found.spelling}" reaches the emitted HTML, and a strict build serves no test attributes`,
        );
      }
      if (htmlHits.length) {
        this.error(`[playwright-elements/testids] strict build failed:\n${htmlHits.join('\n')}`);
      }
      // The emitted files on disk are the contract. On engines where a later
      // `generateBundle` hook mutates its own bundle copy (rolldown-vite), the
      // in-memory scans above cannot see the change, but the written file
      // carries it — so every emitted text artifact is scanned here too.
      if (strict && verifyArtifacts) {
        const diskBundle: Record<string, unknown> = {};
        for (const item of Object.values(bundle)) {
          const chunk = item as { fileName?: string };
          // HTML has its own coordinate-reporting scan above; maps are handled below.
          if (!chunk.fileName || /\.map$/i.test(chunk.fileName) || /\.html?$/i.test(chunk.fileName)) continue;
          const written = join(dir, chunk.fileName);
          if (!existsSync(written)) continue;
          const text = readFileSync(written, 'utf8');
          diskBundle[chunk.fileName] = { code: text, source: text };
        }
        const diskHits = [...retainedAttribute(diskBundle), ...retainedIds(diskBundle)];
        if (diskHits.length) {
          this.error(`[playwright-elements/testids] strict build failed:\n${diskHits.join('\n')}`);
        }
      }
      for (const item of Object.values(bundle)) {
        const chunk = item as { fileName?: string; map?: unknown };
        if (!chunk.fileName) continue;
        const written = join(dir, chunk.fileName);
        if (!existsSync(written)) continue;
        if (/\.(?:[cm]?js|css)$/.test(chunk.fileName)) {
          const code = readFileSync(written, 'utf8');
          if (code.includes('sourceMappingURL=data:')) {
            const sanitized = sanitizeInlineMaps(code);
            if (sanitized !== code) writeFileSync(written, sanitized);
            continue;
          }
        }
        if (!chunk.map) continue;
        const mapFile = written + '.map';
        if (!existsSync(mapFile)) continue;
        try {
          const map = JSON.parse(readFileSync(mapFile, 'utf8')) as MapLike;
          if (applyMapSanitizing(map)) writeFileSync(mapFile, JSON.stringify(map));
        } catch {
          // not a JSON map — leave it
        }
      }
    },
    /**
     * Final in-memory verification. Every `generateBundle` hook runs before
     * `closeBundle`, and with several rollup outputs the hook runs once PER
     * OUTPUT — each captured bundle is re-scanned here, so a plugin with
     * `enforce: 'post'` whose `generateBundle: { order: 'post' }` rewrites
     * `bundle['index.html'].source` in ANY output after our own scan is still
     * caught — also when `build.write: false` never touches the disk.
     * `closeBundle` is the last hook with the bundles in hand, so this is the
     * end of the API guarantee: a plugin that writes files directly in
     * `writeBundle`, bypassing the bundle object, is outside it.
     */
    closeBundle() {
      // Maps: a `generateBundle` hook that runs after ours (`order: 'post'`)
      // can put removed source text back into `chunk.map.sourcesContent` or into
      // the serialized `.map` asset after our own sanitizing pass. closeBundle
      // is the last hook with the bundles in hand, so every captured bundle's
      // maps are cleaned here — on rollup (Vite 5.4.21) the returned output
      // shares these objects, so a programmatic `build.write: false` consumer
      // also gets the clean maps, in EVERY output. On rolldown-vite (Vite 8)
      // each hook gets its own bundle copy, so this cannot reach the returned
      // output there; the written files on disk are sanitized in writeBundle.
      for (const bundle of lastBundles) {
        for (const item of Object.values(bundle)) {
          const chunk = item as { map?: MapLike | null; code?: unknown; source?: unknown; fileName?: string };
          if (!chunk || typeof chunk !== 'object') continue;
          if (chunk.map) applyMapSanitizing(chunk.map);
          if (typeof chunk.fileName === 'string' && /\.map$/i.test(chunk.fileName) && typeof chunk.source === 'string') {
            try {
              const map = JSON.parse(chunk.source) as MapLike;
              if (applyMapSanitizing(map)) chunk.source = JSON.stringify(map);
            } catch {
              // not a JSON map — leave it
            }
          }
          if (typeof chunk.code === 'string' && chunk.code.includes('sourceMappingURL=data:')) {
            const sanitized = sanitizeInlineMaps(chunk.code);
            if (sanitized !== chunk.code) chunk.code = sanitized;
          }
        }
      }
      if (!strict || !verifyArtifacts || !lastBundles.size) return;
      // Every output's bundle, not only the last one: a post generateBundle
      // rewrite of ANY output's HTML is refused here (where the bundle object
      // is shared, rollup / Vite 5.4.21 — also with build.write: false).
      const hits = [...new Set([...lastBundles].flatMap((bundle) => [...retainedAttribute(bundle), ...retainedIds(bundle)]))];
      if (hits.length) {
        this.error(
          `[playwright-elements/testids] strict build failed:\n${hits.join('\n')}\n  ` +
            'A test attribute or ID reached the final bundle after the last generateBundle hook. ' +
            'Do not rewrite bundle assets in a post generateBundle; emit them earlier or set `verify: \'off\'` with a justification.',
        );
      }
    },
  };
};
