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
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import process from 'node:process';
import { makeHelperResolver, unwrapped } from '../cli/resolve';
import { GENERATOR_HEADER } from '../cli/model';
import { loadTypescript, type Ts } from '../cli/tsload';
import { danglingDiagnostic, findDanglingReferences } from './dangling';
import { expandBuildTimeImports } from './expand';
import { testIdPathToValue } from '../builder';
import { makePurityProver } from './purity';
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
  build?: {
    sourcemap?: boolean | string;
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
  buildStart(this: HookContext): Promise<void>;
  transform(this: HookContext, code: string, id: string): Promise<TransformResult | null>;
  buildEnd(this: HookContext): void;
  generateBundle(this: HookContext, options: unknown, bundle: Record<string, unknown>): void;
  writeBundle(this: HookContext, options: { dir?: string }, bundle: Record<string, unknown>): void;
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
  /** Test IDs the analysis planned to remove: value/prefix -> declaration site. */
  let scanTokens = new Map<string, { kind: 'exact' | 'prefix'; at: string }>();

  /** Every entry path a build can start from. */
  const inputPaths = (input: unknown): string[] => {
    if (typeof input === 'string') return [input];
    if (Array.isArray(input)) return input.filter((entry): entry is string => typeof entry === 'string');
    if (input && typeof input === 'object') return Object.values(input as Record<string, unknown>).filter((entry): entry is string => typeof entry === 'string');
    return [];
  };

  /**
   * Entries of the Vite module graph: explicit rollup input, a library entry, or
   * the module scripts of index.html. These start the import walk; the tsconfig
   * only contributes compiler options and path aliases.
   */
  const collectEntries = (config: ViteConfigLike | undefined, viteRoot: string): string[] => {
    const configured = [...inputPaths(config?.build?.rollupOptions?.input), ...inputPaths(config?.build?.lib?.entry)];
    if (configured.length) return configured.map((entry) => resolve(viteRoot, entry));
    const html = join(viteRoot, 'index.html');
    if (existsSync(html)) {
      const text = readFileSync(html, 'utf8');
      const srcs = [...text.matchAll(/<script[^>]+src=["']([^"']+)["']/g)]
        .map((match) => match[1])
        .filter((src) => !/^(?:[a-z]+:)?\/\//.test(src));
      if (srcs.length) return srcs.map((src) => resolve(viteRoot, src.replace(/^\//, '')));
    }
    return [];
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
  ): string[] => {
    const seen = new Set<string>();
    const queue = [...entries];
    const limit = 5000;
    while (queue.length && seen.size < limit) {
      const file = resolve(queue.shift() as string);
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
        const resolved = ts.resolveModuleName(specifier, file, options, ts.sys).resolvedModule?.resolvedFileName;
        if (resolved && !resolved.includes('node_modules')) queue.push(resolved);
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

    const entries = collectEntries(resolvedConfig, viteRoot);
    const entryFiles = new Set(entries.map((entry) => resolve(entry)));
    let files = collectClosure(ts, entries, compilerOptions, viteRoot);
    if (files.length === 0) {
      // No entry found: fall back to the project's own sources, never to test
      // files, so a co-located test cannot block a production build.
      const candidates = configFiles.length
        ? configFiles
        : ts.sys.readDirectory(viteRoot, ['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts', '.mjs', '.cjs'], ['node_modules', 'dist', 'build', 'coverage'], ['**/*']);
      files = candidates
        .map((file) => resolve(file))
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
    const removedSymbols = new Set<import('typescript').Symbol>();
    const removedDeclRangesByFile = new Map<string, [number, number][]>();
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
    });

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
        const file = resolve(source.fileName);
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
      if (inRanges(consumedByFile.get(resolve(ref.source.fileName)) ?? [], pos)) return 'stamp';
      if (inRanges(removedDeclRangesByFile.get(resolve(ref.source.fileName)) ?? [], pos)) return 'removed';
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
     * True when evaluating the module can only declare: every top-level statement
     * is a declaration and no initializer calls, constructs, awaits or assigns. A
     * bare expression statement (`document.title = ...`) or a side-effect
     * `import './x.css'` is an effect, so such a module keeps its import.
     *
     * This is what lets a re-export barrel drop out of the graph once the stamps
     * that read it are gone: the barrel has no effect of its own, while the
     * registry module behind it is recognised by its generator header.
     */
    const hasNoTopLevelEffect = (text: string): boolean => {
      const parsed = ts.createSourceFile('probe.ts', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
      const runsCode = (node: import('typescript').Node): boolean => {
        if (ts.isCallExpression(node) || ts.isNewExpression(node) || ts.isAwaitExpression(node)) return true;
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
      for (const statement of parsed.statements) {
        if (ts.isExpressionStatement(statement)) return false;
        if (ts.isImportDeclaration(statement) && !statement.importClause) return false;
        if (ts.isVariableStatement(statement)) {
          for (const declaration of statement.declarationList.declarations) {
            if (declaration.initializer && runsCode(declaration.initializer)) return false;
          }
        }
      }
      return true;
    };

    const isEffectFreeModule = (moduleName: string, fromFile: string): boolean => {
      const key = `${dirname(fromFile)}|${moduleName}`;
      const cached = effectFreeModules.get(key);
      if (cached !== undefined) return cached;
      let verdict = false;
      const resolved = ts.resolveModuleName(moduleName, fromFile, compilerOptions, ts.sys).resolvedModule?.resolvedFileName;
      if (resolved) {
        const source = program.getSourceFile(resolved);
        const text = source ? source.text : existsSync(resolved) ? readFileSync(resolved, 'utf8') : '';
        const inside = !relative(root, resolved).startsWith('..');
        if (text.startsWith(GENERATOR_HEADER)) verdict = true;
        else if (inside) verdict = hasNoTopLevelEffect(text);
        else verdict = packageDeclaresNoSideEffects(resolved);
      }
      effectFreeModules.set(key, verdict);
      return verdict;
    };

    /** Statically known property name of an object member, if the code fixes it. */
    const staticKeyName = (name: import('typescript').PropertyName): string | undefined => {
      if (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNoSubstitutionTemplateLiteral(name)) {
        return name.text;
      }
      if (!ts.isComputedPropertyName(name)) return undefined;
      const value = unwrapped(ts, name.expression);
      if (ts.isStringLiteralLike(value) || ts.isNoSubstitutionTemplateLiteral(value)) return value.text;
      if (ts.isIdentifier(value)) {
        const declaration = canonical(checker.getSymbolAtLocation(value))?.valueDeclaration;
        if (declaration && ts.isVariableDeclaration(declaration) && declaration.initializer) {
          const initializer = unwrapped(ts, declaration.initializer);
          if (ts.isStringLiteralLike(initializer) || ts.isNoSubstitutionTemplateLiteral(initializer)) {
            return initializer.text;
          }
        }
      }
      return undefined;
    };

    /**
     * Members of a spread value that name the policed attribute. Resolves an object
     * literal, a nested spread and a const-bound local object; a value it cannot
     * read (an import, a parameter) is left to the artifact scan.
     */
    const rawAttributeSites = (
      expression: import('typescript').Expression,
      depth = 0,
    ): import('typescript').Node[] => {
      if (depth > 6) return [];
      const node = unwrapped(ts, expression);
      if (ts.isObjectLiteralExpression(node)) {
        const hits: import('typescript').Node[] = [];
        for (const property of node.properties) {
          if (ts.isSpreadAssignment(property)) {
            hits.push(...rawAttributeSites(property.expression, depth + 1));
            continue;
          }
          if (ts.isPropertyAssignment(property) && staticKeyName(property.name) === attribute) hits.push(property);
        }
        return hits;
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
          return rawAttributeSites(declaration.initializer, depth + 1);
        }
      }
      return [];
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
                  if (attr.name.getText(source) !== attribute) {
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
              if (attr.name.getText(source) === attribute) {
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
              for (const site of rawAttributeSites(spread)) {
                errors.push({
                  file,
                  pos: site.getStart(source),
                  message: `RAW_ATTRIBUTE: ${attribute} inside a JSX spread is not allowed in a strict build; use {...testIdProps(id)}`,
                });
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
                if (safe) {
                  removedSymbols.add(symbol);
                  recordRemovedName(file, node.name.text);
                  const statement = node.parent.parent;
                  if (ts.isVariableStatement(statement) && statement.declarationList.declarations.length === 1) {
                    removedRanges(file).push([statement.getStart(source), statement.getEnd()]);
                    consumed(file).push([statement.getStart(source), statement.getEnd()]);
                    edits(file).push({ start: statement.getStart(source), end: statement.getEnd() });
                  } else if (ts.isVariableStatement(statement)) {
                    // Declarators are a comma-separated list: drop the separator on
                    // the side the removed entry actually has, or the statement is
                    // left with a dangling comma and stops parsing.
                    const declarations = [...statement.declarationList.declarations];
                    const index = declarations.indexOf(node as import('typescript').VariableDeclaration);
                    const start = index > 0 ? declarations[index - 1].getEnd() : node.getStart(source);
                    const end = index > 0 ? node.getEnd() : declarations[index + 1].getStart(source);
                    removedRanges(file).push([node.getStart(source), node.getEnd()]);
                    consumed(file).push([node.getStart(source), node.getEnd()]);
                    edits(file).push({ start, end });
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
      entryFiles.has(resolve(file)) && isExportedDeclaration(declaration);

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
            if (onlyStamps && writesInside(initializer)) {
              errors.push({
                file,
                pos: verdict.ok ? node.getStart(source) : verdict.node.getStart(source),
                message: `SIDE_EFFECT: "${node.name.getText(source)}" is initialised by an expression that writes, and the deleted stamps were its only readers, so the write would leave the bundle; move it before the element`,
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
          if (isEntryExport(file, node)) {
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
          if (ts.isVariableStatement(statement) && statement.declarationList.declarations.length === 1) {
            removedRanges(file).push([statement.getStart(source), statement.getEnd()]);
            consumed(file).push([statement.getStart(source), statement.getEnd()]);
            edits(file).push({ start: statement.getStart(source), end: statement.getEnd() });
          } else if (ts.isVariableStatement(statement)) {
            const declarations = [...statement.declarationList.declarations];
            const index = declarations.indexOf(node);
            const start = index > 0 ? declarations[index - 1].getEnd() : node.getStart(source);
            const end = index > 0 ? node.getEnd() : declarations[index + 1].getStart(source);
            removedRanges(file).push([node.getStart(source), node.getEnd()]);
            consumed(file).push([node.getStart(source), node.getEnd()]);
            edits(file).push({ start, end });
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

    // Pass C: drop import/export specifiers that are dead (aliased to a removed
    // declaration) or left without references, then empty clauses.
    for (const [file, source] of sources) {
      const visit = (node: import('typescript').Node): void => {
        const removeSpecifier = (spec: import('typescript').ImportSpecifier | import('typescript').ExportSpecifier): void => {
          const start = spec.getStart(source);
          edits(file).push({ start, end: Math.min(spec.getEnd() + 1, source.text.length) });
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
                removeSpecifier(spec);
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
          for (const spec of clause.elements) {
            const sym = checker.getSymbolAtLocation(spec.name);
            if (!sym) continue;
            if (removedSymbols.has(canonical(sym) ?? sym)) removed.push(spec);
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
              removeSpecifier(spec);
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
        for (const dangling of findDanglingReferences(ts, removed, file, out)) {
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
  const retainedAttribute = (bundle: Record<string, unknown>): string[] => {
    const hits: string[] = [];
    for (const [fileName, item] of Object.entries(bundle)) {
      if (fileName.endsWith('.map')) continue;
      const chunk = item as { code?: unknown };
      const text = typeof chunk.code === 'string' ? chunk.code : undefined;
      if (!text) continue;
      const needles = [`'${attribute}'`, `"${attribute}"`, '`' + attribute + '`'];
      if (needles.some((needle) => text.includes(needle))) {
        hits.push(
          `  RETAINED_ATTRIBUTE: "${attribute}" reaches ${fileName}; a raw attribute arrived through a spread the analysis could not read. ` +
            'Use {...testIdProps(id)}, or set `verify: \'off\'` when your own code legitimately names the attribute',
        );
      }
    }
    return hits;
  };

  const retainedIds = (bundle: Record<string, unknown>): string[] => {
    const hits: string[] = [];
    for (const [fileName, item] of Object.entries(bundle)) {
      if (fileName.endsWith('.map')) continue;
      const chunk = item as { code?: unknown; source?: unknown };
      const text = typeof chunk.code === 'string' ? chunk.code : typeof chunk.source === 'string' ? chunk.source : undefined;
      if (!text) continue;
      for (const [token, meta] of scanTokens) {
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
      root = config.root;
      resolvedConfig = config;
    },
    async buildStart() {
      await analyzeAll(root);
    },
    /**
     * The plan must reflect the file as it is now. In dev a module changes
     * between requests while `buildStart` already ran, and returning the startup
     * plan handed Vite the old text; the on-disk content decides instead.
     */
    async transform(_code, id) {
      const file = resolve(id.split('?')[0]);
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
        const file = resolve(id.split('?')[0]);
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
    generateBundle(_options, bundle) {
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
    writeBundle(options, bundle) {
      // rolldown-vite may re-attach sourcesContent after generateBundle, so
      // sanitize what actually landed on disk as the reliable last step - in a
      // separate `.map` file and inside an inline `sourceMappingURL` alike.
      const dir = options.dir ?? join(root, 'dist');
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
  };
};
