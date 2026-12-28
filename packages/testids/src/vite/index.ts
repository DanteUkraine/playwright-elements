/**
 * Vite adapter for @playwright-elements/testids (node-only entry point).
 *
 * `testIdsPlugin()` is the macro lane: it refuses a `data-testid` written by
 * hand (`RAW_ATTRIBUTE`), proves every `{...testIdProps('path'[, key])}` stamp
 * on a DOM element, and removes the stamp BEFORE JSX lowering
 * (`enforce: 'pre'`), so neither the value, the path nor the codec reaches a
 * production bundle.
 *
 * The transform is deliberately narrow - only shapes that can be proven
 * reliably are rewritten; everything else fails the build with a
 * `file:line:col` diagnostic instead of being guessed at:
 *
 * - A stamp is `{...testIdProps(id)}` / `{...testIdProps(id, key)}`, the last
 *   spread on the element, with `testIdProps` resolved through the package's
 *   `/macro` entry rather than through a local alias or a shadowed binding
 *   (`MACRO_ALIAS`, `MACRO_SHADOWED`, `MACRO_MULTIPLE`, `MACRO_NOT_LAST`).
 *   The path must be a literal (`MACRO_PATH_NOT_LITERAL`, `MACRO_INVALID_PATH`)
 *   and the key must be a `string`-typed local live at the stamp
 *   (`MACRO_KEY_TYPE`, `MACRO_KEY_FORM`, `MACRO_KEY_BINDING`). An element the
 *   macro cannot be attached to is `MACRO_NON_DOM`.
 * - An opaque spread (`{...rest}`) is allowed through - forwarding props is
 *   legitimate - but on an element that carries a stamp it is `UNSAFE_SPREAD`
 *   unless wrapped in `omitTestIdAttribute(rest)`: only then can the plugin
 *   prove an attribute a caller injected cannot survive.
 * - A raw `data-testid` in JSX, `setAttribute('data-testid', ...)`,
 *   `dataset.testid` or a markup string is `RAW_ATTRIBUTE` wherever it appears,
 *   except in a test file a dev server or Vitest serves: it may write the
 *   attribute and forward it, since nothing it renders ships.
 * - Flag priority matches the runtime emitter: `PE_TESTIDS=on` keeps the
 *   attributes even in a production build (E2E lane); `PE_TESTIDS=off` strips
 *   even in dev; otherwise a build strips and `vite dev` emits - in dev the
 *   stamp is rewritten to `stampProps(...)`, so no variable is involved.
 * - Production artifacts carry no test attributes, no test ID values, and no
 *   removed text through source maps: the HTML entries, `public/` HTML/SVG,
 *   every emitted chunk (in-memory and on disk) are scanned, and maps are
 *   sanitized. A module the analysis could not read (`?raw`/`?url`/... query
 *   imports, injected imports) fails as `UNANALYZED_MODULE`.
 *
 * The whole project is analyzed once with the TS checker (aliases, namespace
 * imports and re-export chains resolve; a shadowed local does not). The plugin
 * is typed structurally so this package stays zero-dependency; it is assignable
 * to Vite's `Plugin` type in the consumer project.
 *
 * @packageDocumentation
 */

import { existsSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import process from 'node:process';
import { DECLARATION_MODULES } from '../analyze/model';
import { isScannable, isTestFile, resolveProject } from '../cli/scan';
import { loadTypescript, type Ts } from '../cli/tsload';
import { encodeStampValue, STAMP_VALUE_PREFIX, TEST_ID_MACRO_NAME } from '../stamp';
import { analyzeProject } from '../analyze/declarations';
import { analyzeDomWrites } from '../cli/dom-writes';
import { parseForwardEntries, resolveForwardEntries, unresolvedForwardDiagnostics, type ForwardMatcher, type ForwardResolution } from '../cli/forward';
import { analyzeStamps, createStampIndex, dedupeStamps, FORWARD_HELPER_NAME, validateStamps, type StampRecord } from '../cli/stamps';
import { GENERATOR_HEADER } from '../cli/header';
import { analyzeStampCalls } from '../cli/stamp-calls';
import { Failure, type Diagnostic } from '../cli/diagnostics';
import { applyEdits, helperEdits, isMacroModuleId, isMacroScriptId, parseJsxModule, parseModule, transformMacroModule } from './macro';
import { tokenScanner } from './tokens';
import { findHtmlAttribute } from './html';
import { applyMapSanitizing, sanitizeInlineMaps, type MapLike } from './maps';
import { lineShiftMap, type LineSourceMap } from './source-map';
import { flagVariant, isOwnStrippable, pathKey } from './paths';


/** Options for {@link testIdsPlugin}. */
export interface TestIdsPluginOptions {
  /**
   * Path of the registry `generate-registry` writes, relative to the Vite root
   * (default `src/testIds/registry.generated.ts`).
   *
   * The generated module is the typed mirror of the stamps, not a runtime
   * dependency of the application: a module that imports it fails the
   * production build, because the import ships the codec and the path table
   * into the artifact and renders an ID that production is supposed to strip.
   */
  readonly registry?: string;
  /**
   * Components that pass a stamp on to the one DOM element they render, as
   * `<module>#<export>` (`next/link#default`, `./src/ui/IconButton#IconButton`).
   * A stamp on any other component is `MACRO_NON_DOM`. Give
   * `generate-registry` the same entries (`--forward`), or the registry
   * refuses the stamps this build accepts.
   */
  readonly forward?: readonly string[];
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
  /** What one graph module imports, and what imports it. */
  getModuleInfo?(id: string): { readonly importers?: readonly string[]; readonly importedIds?: readonly string[] } | null;
  /**
   * Rollup's resolver: the id a specifier resolves to through EVERY plugin, so
   * a `resolveId` another plugin implements (a virtual module re-exporting the
   * package runtime) is visible here and not in the source text.
   */
  resolve?(source: string, importer?: string, options?: { skipSelf?: boolean }): Promise<{ id: string } | null>;
}

interface TransformResult {
  code: string;
  /**
   * `null` when the edit did not move a line - Vite then keeps its own mapping,
   * which is exact. A map when it did: the alternative was claiming the lines
   * were unchanged while a multi-line stamp shifted every one of them.
   */
  map: LineSourceMap | null;
}

export interface TestIdsVitePlugin {
  readonly name: string;
  readonly enforce: 'pre';
  apply(config: ViteConfigLike, env: { command: 'build' | 'serve' }): boolean;
  /**
   * Points the lane flag module (`./flag` inside `strippable`) at the constant
   * variant this build needs, so the lane does not depend on how the bundler
   * folds `process.env`.
   */
  resolveId(source: string, importer?: string): string | null;
  configResolved(config: ViteConfigLike): void;
  transformIndexHtml(html: string): string;
  buildStart(this: HookContext): Promise<void>;
  transform(this: HookContext, code: string, id: string): Promise<TransformResult | null>;
  buildEnd(this: HookContext): Promise<void>;
  generateBundle: {
    readonly order: 'post';
    handler(this: HookContext, options: unknown, bundle: Record<string, unknown>): void;
  };
  writeBundle(this: HookContext, options: { dir?: string }, bundle: Record<string, unknown>): void;
  closeBundle(this: HookContext): void;
}

const SOURCE_RE = /\.[cm]?[jt]sx?$/;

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
 *   plugins: [testIdsPlugin(), react()],
 * });
 * ```
 */
export const testIdsPlugin = (options: TestIdsPluginOptions = {}): TestIdsVitePlugin => {
  // 2.0 has ONE mode: the JSX stamp is the only declaration form, the policed
  // attribute is data-testid, and the artifact scan always runs. The old
  // `macro`/`strip`/`attribute`/`verify` switches are gone from the API; the
  // strict-lane code they used to enable is unreachable and is removed with
  // the rest of the 1.x surface.
  const attribute = 'data-testid';
  const forwardEntries = parseForwardEntries(options.forward ?? []);
  if (forwardEntries.errors.length) throw new Error(`[playwright-elements/testids] ${forwardEntries.errors.join('; ')}`);
  /** Macro-mode state: build lane, the owning subproject program per file, analyzed files, known stamp values. */
  let macroCommand: 'build' | 'serve' = 'build';
  /**
   * One entry per analysable TSX file, resolved through the subproject that OWNS
   * it: two referenced tsconfigs may map the same alias to different modules, so
   * a merged-option program checked a key against the wrong `RowKey` type (the
   * CLI builds one program per subproject for exactly this reason).
   */
  let macroFiles = new Map<
    string,
    {
      readonly program: import('typescript').Program;
      readonly checker: import('typescript').TypeChecker;
      readonly sourceFile: import('typescript').SourceFile;
      readonly forward: ForwardMatcher;
      /** The path its tsconfig lists it by, which its records name; under a linked directory, not its real one. */
      readonly listed: string;
    }
  >();
  /** Every stamp declared in the project, deduplicated by declaration site. */
  let macroProjectStamps: StampRecord[] = [];
  /** The same stamps, indexed for the per-module question. */
  let macroStampIndex = createStampIndex(macroProjectStamps);
  /**
   * Imports written in modules Vite really transformed, with their coordinates:
   * the production graph must not depend on the generated registry or on the
   * test runtime, and only the graph (not the tsconfig) knows what ships.
   */
  const macroImports = new Map<string, { specifier: string; line: number; column: number }[]>();
  /** Stamps of modules Vite really transformed (they may live outside the tsconfig). */
  const macroBundledStamps = new Map<string, StampRecord>();
  const macroAnalyzed = new Set<string>();
  /**
   * Values planned for removal, per module. A transform replaces its module's
   * set whole, so a renamed or deleted stamp stops being a token the artifact
   * scan expects - and a token the next module legitimately reuses is not
   * reported as residue left by the edited one.
   */
  const macroTokensByFile = new Map<string, Set<string>>();
  const scanMacroTokens = (): ((text: string) => string[]) => {
    const union = new Set<string>();
    for (const tokens of macroTokensByFile.values()) for (const token of tokens) union.add(token);
    return tokenScanner(union);
  };
  /** Production lane in macro mode: PE_TESTIDS=off strips even in dev, =on keeps even in build; else build strips. */
  const macroStrip = (): boolean => {
    const pe = process.env.PE_TESTIDS;
    if (pe === 'off') return true;
    if (pe === 'on') return false;
    return macroCommand === 'build';
  };

  let root = process.cwd();
  /** Absolute path of the module `generate-registry generate` writes. */
  const registryFile = (): string => pathKey(resolve(root, options.registry ?? 'src/testIds/registry.generated.ts'));
  /** The TS module cached by the last analysis; `buildEnd` reuses it for the structural marker scan. */
  let tsModule: Ts | undefined;
  let resolvedConfig: ViteConfigLike | undefined;
  /**
   * Every bundle object a `generateBundle` hook handed over, one PER rollup
   * output: with several `rollupOptions.output` entries the hook runs once per
   * output, and the final `closeBundle` re-scan has to check them ALL — keeping
   * only the last would miss a late mutation in an earlier output.
   */
  const lastBundles = new Set<Record<string, unknown>>();
  /**
   * Applies Vite's `resolve.alias` to a specifier with Vite's matching rules: a
   * string `find` matches the id itself or a `find/…` prefix, a RegExp replaces.
   */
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
/**
 * Markers that make a verbatim query copy (`?raw` & co) unsafe to ship unstripped.
 * Decided STRUCTURALLY, not by name regex: an aliased import
 * (`import { defineTestId as declare } …; declare('raw.secret')`) is a marker,
 * a JSX attribute (`<p data-testid="x">`) is a marker, an import of the
 * generated registry is a marker - while a local function that merely spells
 * `factory` is NOT (it does not come from the package). A string literal that
 * spells the attribute name, or holds a tag carrying it, is a marker too.
 */
const MARKER_HELPERS: ReadonlySet<string> = new Set([
  'defineTestId',
  'defineTestIdScope',
  'testIdProps',
  'testIdValue',
  'sid',
  'factory',
  'bareFactory',
  'unsafeId',
  'ns',
  'assertNoPrefixCollisions',
  'isIdFactory',
  'testIdPathToValue',
  'omitTestIdAttribute',
]);

/**
 * Module specifiers whose exports are the testids helpers: the scoped package
 * (and its subpaths), the `playwright-elements/testids` subpath of the root
 * package, and the root package itself (it re-exports the testids module).
 */
const MARKER_PACKAGE_MODULES: ReadonlySet<string> = new Set([...DECLARATION_MODULES, 'playwright-elements']);

/** Per-plugin cache: file -> (name visible in that file -> package helper name). */
const helperNamesCache = new Map<string, Map<string, string>>();

/**
 * Resolves a package specifier to a file on disk through Node's own resolver:
 * an installed dependency's `?raw` copy ships that file's TEXT, so the location
 * the author needs to see is the import, and the file it resolves to.
 */
const resolvePackageFile = (specifier: string, containingFile: string): string | undefined => {
  try {
    const resolved = createRequire(containingFile).resolve(specifier);
    return SOURCE_RE.test(resolved) ? pathKey(resolved) : undefined;
  } catch {
    return undefined;
  }
};

/** Resolves a relative specifier to a source file on disk, like the import walk. */
const resolveRelativeFile = (specifier: string, containingFile: string): string | undefined => {
  if (!specifier.startsWith('.')) return undefined;
  const base = join(dirname(containingFile), specifier);
  for (const candidate of [base, ...PROBE_EXTENSIONS.map((ext) => base + ext), ...PROBE_INDEX_SUFFIXES.map((s) => base + s)]) {
    if (SOURCE_RE.test(candidate) && existsSync(candidate)) return pathKey(candidate);
  }
  return undefined;
};

/**
 * The package-origin helper names visible in a file: direct imports from the
 * testids packages AND names reached through SUPPORTED re-export chains —
 * `export { defineTestId as make } from '@playwright-elements/testids'` in a
 * barrel, then `import { make } from './barrel'` in another file, is still the
 * package helper by symbol, so a ?raw copy of that file carries test metadata.
 * The relative import/export graph is walked from disk, depth-capped and
 * cycle-safe (the cache doubles as the in-progress marker).
 */
const packageHelperNamesIn = (ts: Ts, fileName: string, code: string, seen: Set<string>): Map<string, string> => {
  const cached = helperNamesCache.get(fileName);
  if (cached) return cached;
  const map = new Map<string, string>();
  helperNamesCache.set(fileName, map);
  if (seen.has(fileName)) return map;
  seen.add(fileName);
  const kind = /\.(tsx|jsx)$/.test(fileName) ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(fileName, code, ts.ScriptTarget.Latest, true, kind);
  const namesOfModule = (spec: string): Map<string, string> | undefined => {
    if (MARKER_PACKAGE_MODULES.has(spec)) {
      // The package modules export every MARKER_HELPERS member under its own name.
      return new Map([...MARKER_HELPERS].map((h) => [h, h] as [string, string]));
    }
    const target = resolveRelativeFile(spec, fileName);
    if (!target) return undefined;
    let targetCode: string;
    try {
      targetCode = readFileSync(target, 'utf8');
    } catch {
      return undefined;
    }
    return packageHelperNamesIn(ts, target, targetCode, seen);
  };
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteralLike(stmt.moduleSpecifier)) {
      const names = namesOfModule(stmt.moduleSpecifier.text);
      const clause = stmt.importClause;
      if (!names || !clause || clause.isTypeOnly || !clause.namedBindings || !ts.isNamedImports(clause.namedBindings)) continue;
      for (const el of clause.namedBindings.elements) {
        if (el.isTypeOnly) continue;
        const imported = (el.propertyName ?? el.name).text;
        const helper = names.get(imported);
        if (helper) map.set(el.name.text, helper);
      }
    } else if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier && ts.isStringLiteralLike(stmt.moduleSpecifier) && !stmt.isTypeOnly) {
      const names = namesOfModule(stmt.moduleSpecifier.text);
      if (!names) continue;
      if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) {
          if (el.isTypeOnly) continue;
          const inTarget = (el.propertyName ?? el.name).text;
          const helper = names.get(inTarget);
          if (helper) map.set(el.name.text, helper);
        }
      } else {
        // `export * from './barrel'` re-exports everything the target exposes.
        for (const [k, v] of names) map.set(k, v);
      }
    }
  }
  return map;
};

const hasTestIdMarkers = (ts: Ts, fileName: string, code: string, attribute: string, macros = false): boolean => {
  const kind = /\.(tsx|jsx)$/.test(fileName) ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(fileName, code, ts.ScriptTarget.Latest, true, kind);
  // Package-origin helper names in THIS file, through direct imports and
  // supported re-export chains alike (see packageHelperNamesIn).
  const localHelpers = new Set<string>(packageHelperNamesIn(ts, fileName, code, new Set<string>()).keys());
  const nsHelpers: string[] = [];
  let registryImport = false;
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt)) continue;
    const spec = stmt.moduleSpecifier;
    if (!ts.isStringLiteralLike(spec)) continue;
    const mod = spec.text;
    if (mod.includes('registry.generated')) registryImport = true;
    if (!MARKER_PACKAGE_MODULES.has(mod)) continue;
    const clause = stmt.importClause;
    if (!clause || clause.isTypeOnly || !clause.namedBindings) continue;
    if (ts.isNamespaceImport(clause.namedBindings)) {
      nsHelpers.push(clause.namedBindings.name.text);
    }
  }
  if (registryImport) return true;
  const attrLower = attribute.toLowerCase();
  let marker = false;
  const visit = (n: import('typescript').Node): void => {
    if (marker) return;
    // In macro mode the stamp callee is an ambient global, not an import: a
    // CALL to it is the marker (a visible label that merely spells
    // `testIdProps(example)` is a JSX text node, and a string literal is data,
    // so neither reaches this branch).
    if (
      macros &&
      ts.isCallExpression(n) &&
      ts.isIdentifier(n.expression) &&
      n.expression.text === TEST_ID_MACRO_NAME
    ) {
      marker = true;
      return;
    }
    if (ts.isIdentifier(n) && localHelpers.has(n.text)) {
      const parent = n.parent;
      // The import binding itself is not a use; any other reference is.
      if (!(parent && ts.isImportSpecifier(parent) && parent.name === n)) {
        marker = true;
        return;
      }
    }
    if (
      nsHelpers.length &&
      ts.isPropertyAccessExpression(n) &&
      ts.isIdentifier(n.expression) &&
      nsHelpers.includes(n.expression.text) &&
      MARKER_HELPERS.has(n.name.text)
    ) {
      marker = true;
      return;
    }
    if (ts.isJsxAttribute(n) && n.name && n.name.getText(sf).toLowerCase() === attrLower) {
      marker = true;
      return;
    }
    if (ts.isStringLiteral(n) && (n.text.toLowerCase() === attrLower || findHtmlAttribute(n.text, attribute) !== undefined)) {
      marker = true;
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return marker;
};

/**
 * True when the expression is passed to an HTML sink: an `innerHTML` /
 * `outerHTML` assignment (the expression is the right-hand side) or an
 * `insertAdjacentHTML` / `document.write(ln)` argument. `el.textContent = …`
 * is a TEXT sink and returns false - it renders markup as text.
 */
const atHtmlSink = (ts: Ts, node: import('typescript').Node): boolean => {
  let current: import('typescript').Node = node;
  // Walk up from template PARTS to the whole template expression; a
  // NoSubstitutionTemplateLiteral IS already the whole literal, so it must not
  // step to its parent here (that would skip the sink check one level up).
  while (
    ts.isTemplateHead(current) ||
    ts.isTemplateMiddle(current) ||
    ts.isTemplateTail(current) ||
    ts.isTemplateExpression(current)
  ) {
    current = current.parent;
  }
  const parent = current.parent;
  if (!parent) return false;
  if (
    ts.isBinaryExpression(parent) &&
    parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
    parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
    parent.right === current &&
    ts.isPropertyAccessExpression(parent.left) &&
    (parent.left.name.text === 'innerHTML' || parent.left.name.text === 'outerHTML')
  ) {
    return true;
  }
  if (ts.isCallExpression(parent) && parent.arguments.includes(current as never)) {
    const callee = parent.expression;
    if (ts.isPropertyAccessExpression(callee)) {
      if (callee.name.text === 'insertAdjacentHTML') return true;
      if (
        (callee.name.text === 'write' || callee.name.text === 'writeln') &&
        ts.isIdentifier(callee.expression) &&
        callee.expression.text === 'document'
      ) {
        return true;
      }
    }
  }
  return false;
};

  const PROBE_EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts', '.mjs', '.cjs'];
  const PROBE_INDEX_SUFFIXES = ['/index.ts', '/index.tsx', '/index.js', '/index.jsx'];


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
  // A string literal in a chunk is HTML only when it reaches an HTML sink in
  // the (minified) code: `el.innerHTML = "<..."`, `insertAdjacentHTML(.., "..")`,
  // `document.write("..")`. `el.textContent = "<div data-testid=..>"` renders as
  // text and must not be refused.
  /**
   * Chunk-level scan, structural: only chunks that spell the attribute name at
   * all are parsed (a cheap `includes` gate - clean production chunks never
   * reach the parser). A string/template literal is HTML only when it reaches
   * an HTML sink, directly or through a direct local const
   * (`const markup = '<p data-testid=..>'; el.insertAdjacentHTML('beforeend', markup)`).
   * Regex literal-pairing is not used: minified code pairs backticks
   * unpredictably, so a "template" match can swallow unrelated code.
   */
  const htmlAttrInStringLiterals = (ts: Ts, code: string, name: string): boolean => {
    if (!code.includes(name)) return false;
    const sf = ts.createSourceFile('chunk.js', code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    const constLiterals = new Map<string, import('typescript').Node[]>();
    const collect = (node: import('typescript').Node): void => {
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.initializer &&
        (ts.isStringLiteral(node.initializer) || ts.isNoSubstitutionTemplateLiteral(node.initializer)) &&
        (node.parent.flags & ts.NodeFlags.Const) !== 0
      ) {
        const list = constLiterals.get(node.name.text) ?? [];
        list.push(node.initializer);
        constLiterals.set(node.name.text, list);
      }
      ts.forEachChild(node, collect);
    };
    collect(sf);
    let hit = false;
    const carries = (n: import('typescript').Node): boolean =>
      (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) &&
      findHtmlAttribute((n as unknown as { text: string }).text, name) !== undefined;
    const visit = (node: import('typescript').Node): void => {
      if (hit) return;
      if (carries(node) && atHtmlSink(ts, node)) {
        hit = true;
        return;
      }
      if (ts.isIdentifier(node) && constLiterals.has(node.text) && atHtmlSink(ts, node)) {
        for (const lit of constLiterals.get(node.text) ?? []) {
          if (carries(lit)) {
            hit = true;
            return;
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    return hit;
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
          : new RegExp(`(?:^|[\\s\"'])${attribute}(?:[=\\s\"'>])`, 'i').test(asset);
        if (spelled) {
          hits.push(
            `  RETAINED_ATTRIBUTE: "${attribute}" reaches ${fileName}; an HTML entry or an emitted asset carries the attribute name, and a strict build serves no test attributes`,
          );
        }
        continue;
      }
      const text = typeof chunk.code === 'string' ? chunk.code : undefined;
      if (!text) continue;
      const needles = [`'${attribute}'`, `\"${attribute}\"`, '`' + attribute + '`'];
      // A quoted attribute name in a chunk is a hit - unless it is only a KEY:
      // the rest-exclusion pattern (`{ 'data-testid': _t, ...rest }`) legitimately
      // carries the name as a binding/property key and emits no attribute.
      let named = needles.some((needle) => text.includes(needle));
      if (named && tsModule !== undefined && text.includes(attribute)) {
        const sf = tsModule.createSourceFile('chunk.js', text, tsModule.ScriptTarget.Latest, true, tsModule.ScriptKind.JS);
        let onlyKeys = true;
        const visit = (n: import('typescript').Node): void => {
          if (!onlyKeys) return;
          if ((tsModule!.isStringLiteral(n) || tsModule!.isNoSubstitutionTemplateLiteral(n)) && n.text === attribute) {
            const parent = n.parent;
            // Only a DESTRUCTURING binding key (`{ 'data-testid': _t, ...rest }`)
            // emits no attribute. An object-literal property
            // (`{ 'data-testid': 'x' }`) is a real attribute write when spread.
            const pn: import('typescript').Node | undefined = tsModule!.isBindingElement(parent) ? parent.propertyName : undefined;
            const isKey =
              pn === n || (pn !== undefined && tsModule!.isComputedPropertyName(pn) && pn.expression === n);
            if (!isKey) onlyKeys = false;
          }
          tsModule!.forEachChild(n, visit);
        };
        visit(sf);
        if (onlyKeys) named = false;
      }
      // The name can also sit inside an HTML string the module writes.
      const inHtmlString = !named && tsModule !== undefined && htmlAttrInStringLiterals(tsModule, text, attribute);
      if (named || inHtmlString) {
        hits.push(
          `  RETAINED_ATTRIBUTE: "${attribute}" reaches ${fileName}; ` +
            (inHtmlString
              ? 'an HTML string written by a module carries the attribute name, and a strict build serves no test attributes'
              : "a raw attribute arrived through a spread the analysis could not read. Use {...testIdProps(id)}, and keep the attribute name out of your own code: a production build serves no test attributes, and 2.0 has no switch that turns this check off"),
        );
      }
    }
    return hits;
  };

  /**
   * Vite copies `public/` into the output directory verbatim and after
   * `generateBundle`, so a file there never reaches the bundle asset scan - yet
   * the browser serves it with the attribute written in it, or with the source
   * of a stamp the build exists to strip. The public directory itself is
   * scanned instead: HTML/SVG for the attribute (with source coordinates) and
   * source files for test-ID markers.
   */
  const scanPublicDir = (lane: 'strict' | 'macro' = 'strict'): void => {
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
        const rel = relative(root, full).split('\\').join('/');
        // SVG is copied verbatim too and served as image/svg+xml, so the same
        // production contract applies to it.
        if (/\.(?:html?|svg)$/i.test(entry.name)) {
          const text = readFileSync(full, 'utf8');
          const found = findHtmlAttribute(text, attribute);
          if (!found) continue;
          const before = text.slice(0, found.index);
          const line = before.split('\n').length;
          const column = found.index - before.lastIndexOf('\n');
          hits.push(
            `  ${rel}:${line}:${column} RETAINED_ATTRIBUTE: "${found.spelling}" is written in a public file Vite copies verbatim, and ${lane === 'macro' ? 'a macro production build' : 'a strict build'} serves no test attributes; remove it there, or set it from a stamp that the build strips`,
          );
          continue;
        }
        // A SOURCE file in `public/` is copied verbatim like any other, so a
        // stamp call in it ships its own source and path into the output
        // directory - the browser serves it, and no transform ever saw it. The
        // attribute scan above cannot see a call, so the file is judged by its
        // test-ID markers instead.
        if (!SOURCE_RE.test(entry.name) || /\.d\.[cm]?ts$/.test(entry.name) || tsModule === undefined) continue;
        let sourceText = '';
        try {
          sourceText = readFileSync(full, 'utf8');
        } catch {
          continue;
        }
        if (!hasTestIdMarkers(tsModule, full, sourceText, attribute, lane === 'macro')) continue;
        hits.push(
          `  ${rel} UNANALYZED_MODULE: the file sits in the public directory Vite copies verbatim, and it declares a test ID (a stamp call, a test-ID helper import or the attribute name); production serves no test IDs, so move it out of public/ and import it normally, or remove the stamp`,
        );
      }
    };
    walk(dir);
    if (hits.length) {
      const err = new Error(
        `[playwright-elements/testids] ${lane === 'macro' ? 'macro production' : 'strict'} build failed:\n${hits.join('\n')}`,
      );
      (err as { __testidsStrict?: boolean }).__testidsStrict = true;
      throw err;
    }
  };


  /** What the tsconfigs said when the last analysis read them: the files of each project, and its options. */
  let macroProjectShape = '';
  const shapeOf = ({ projects }: ReturnType<typeof resolveProject>): string =>
    JSON.stringify(projects.map(({ files, options }) => [files, options]));

  /**
   * Analyzes the whole project in macro mode: one program per referenced
   * subproject (the CLI's model), the stamps of every TSX file, and the
   * cross-file uniqueness verdict. The transform then reads the checker of the
   * program that actually owns the file, so generator and transformer judge the
   * same project with the same options.
   *
   * A tsconfig that cannot be read, saved half-way in dev, leaves the previous
   * analysis in place: it still answers for every module that did not change.
   */
  const analyzeMacroProject = (): Diagnostic[] => {
    if (!tsModule) return [];
    let project;
    try {
      project = resolveProject(tsModule, root, undefined, undefined);
    } catch {
      return [];
    }
    macroFiles = new Map();
    macroProjectStamps = [];
    macroStampIndex = createStampIndex(macroProjectStamps);
    macroProjectShape = shapeOf(project);
    const diagnostics: Diagnostic[] = [];
    const records: StampRecord[] = [];
    const forwardResolutions: ForwardResolution[] = [];
    /** A legacy declaration anywhere in the program: the CLI refuses it, the graph must too. */
    const legacy: string[] = [];
    for (const sub of project.projects) {
      if (!sub.files.length) continue;
      let program: import('typescript').Program;
      try {
        program = tsModule.createProgram({ rootNames: [...sub.files], options: sub.options as never });
      } catch {
        continue;
      }
      // The generated registry is the OUTPUT of the CLI, not a source of
      // declarations: it legitimately holds defineTestId calls, so it is judged
      // by the import audit (a module may not import it) instead.
      const registry = registryFile();
      const scannable = sub.files.filter((f) => pathKey(f) !== registry);
      try {
        const declarations = analyzeProject(tsModule, program, root, scannable, new Set());
        diagnostics.push(...declarations.diagnostics);
        if (declarations.entries.length || declarations.scopes.length) {
          const first = declarations.entries[0] ?? declarations.scopes[0];
          legacy.push(first.location);
        }
      } catch {
        /* a subproject the declaration analysis cannot read is not a stamp problem */
      }
      const checker = program.getTypeChecker();
      const forwarding = resolveForwardEntries(tsModule, program, project.root, forwardEntries.entries);
      forwardResolutions.push(forwarding);
      for (const file of sub.files) {
        const sourceFile = program.getSourceFile(file) ?? program.getSourceFile(file.replace(/\//g, '\\'));
        if (!sourceFile) continue;
        const key = pathKey(file);
        // The FIRST subproject that can read the file owns it; a file included
        // in two projects is still one declaration site (see dedupeStamps).
        // Plain modules are kept too: the forwarding helper there is recognized
        // by SYMBOL, exactly like in TSX, so a local parameter that spells an
        // import alias is never rewritten.
        if (!macroFiles.has(key)) macroFiles.set(key, { program, checker, sourceFile, forward: forwarding.matches, listed: file });
        // A hand-written attribute is refused in every module, JSX or not:
        // setAttribute, dataset.testid and a markup string all write the name
        // the artifact scan must not find.
        diagnostics.push(...analyzeDomWrites(tsModule, sourceFile, file, attribute));
        if (/\.[jt]sx$/.test(file)) {
          const result = analyzeStamps(tsModule, sourceFile, checker, file, attribute, forwarding.matches);
          diagnostics.push(...result.diagnostics);
          records.push(...result.stamps);
        }
        // The generated registry mirrors these declarations; it is not one of them.
        if (sourceFile.text.startsWith(GENERATOR_HEADER)) continue;
        // `stampId` in a plain module is a declaration too, and the registry is
        // built from both forms. Without this pass a path declared once as a JSX
        // stamp and once as a code call built fine in the E2E lane and failed
        // only at `generate-registry check` - the CLI ran two passes, the
        // adapter one.
        const calls = analyzeStampCalls(tsModule, sourceFile, checker, file);
        diagnostics.push(...calls.diagnostics);
        records.push(...calls.stamps);
      }
    }
    macroProjectStamps = dedupeStamps(records);
    macroStampIndex = createStampIndex(macroProjectStamps);
    diagnostics.push(...unresolvedForwardDiagnostics(forwardEntries.entries, forwardResolutions, project.root));
    if (legacy.length) {
      diagnostics.push({
        code: 'LEGACY_DECLARATION',
        location: legacy[0],
        message:
          'the testIdProps JSX stamp (or stampId) is the single source of test ID declaration in 2.0, but defineTestId/defineTestIdScope calls were also found in the scanned sources; replace each one with a stamp - {...testIdProps("<path>")} on a DOM element, or stampId("<path>") where you build the value yourself',
      });
    }
    return diagnostics;
  };

  /**
   * Whether another analysis would hold `file`, which the last one did not.
   * The answer costs a file listing, and a test file, which no scan lists, not
   * even that: Vitest hands the plugin every one of them.
   */
  const joinsProject = (file: string): boolean => {
    if (!tsModule || !isScannable(file, undefined)) return false;
    try {
      const project = resolveProject(tsModule, root, undefined, undefined);
      // A tsconfig can list what no program reads (a .jsx without allowJs): the same lists again add nothing.
      return project.files.some((listed) => pathKey(listed) === file) && shapeOf(project) !== macroProjectShape;
    } catch {
      return false;
    }
  };

  /** Whether another analysis would read a new text: not when only a plugin ahead of this one changed the module. */
  const changedOnDisk = (file: string, sourceFile: import('typescript').SourceFile): boolean =>
    tsModule?.sys.readFile(file) !== sourceFile.text;

  /**
   * Whether the project on disk is no longer the one the last analysis read: a
   * tsconfig, or any source of its programs. Reads every source, so it is asked
   * only before a refusal, which a change in ANOTHER file may have cleared.
   */
  const projectChanged = (): boolean => {
    if (!tsModule) return false;
    try {
      if (shapeOf(resolveProject(tsModule, root, undefined, undefined)) !== macroProjectShape) return true;
    } catch {
      return false;
    }
    const programs = new Set([...macroFiles.values()].map(({ program }) => program));
    return [...programs].some((program) =>
      program
        .getSourceFiles()
        .some(
          (source) =>
            !program.isSourceFileFromExternalLibrary(source) &&
            !program.isSourceFileDefaultLibrary(source) &&
            changedOnDisk(source.fileName, source),
        ),
    );
  };

  /** Why the project cannot be read as it is on disk now; empty when it can be. */
  const projectFailure = (): readonly Diagnostic[] => {
    if (!tsModule) return [];
    try {
      resolveProject(tsModule, root, undefined, undefined);
      return [];
    } catch (error) {
      return error instanceof Failure ? error.diagnostics : [];
    }
  };

  /**
   * What an author has to fix when a module was refused only because the
   * analysis does not hold its text: the refusal itself names the tsconfig's
   * `include`, which is not the reason in either case here.
   */
  const outdatedNote = (file: string, held: import('typescript').SourceFile | undefined, errors: readonly Diagnostic[]): string => {
    if (!errors.some(({ code }) => code === 'MACRO_OUT_OF_PROJECT' || code === 'UNSAFE_SPREAD')) return '';
    if (held && !changedOnDisk(file, held)) {
      return '\n  Another plugin changed this module before testIdsPlugin() read it, so it was judged as one no tsconfig includes; list testIdsPlugin() before that plugin. One that changes it in `load` always runs first and has to leave the module out.';
    }
    if (isTestFile(file)) return '\n  A test file is never part of the project, whatever a tsconfig includes; move the stamp into a component the test renders.';
    const failure = projectFailure();
    if (!failure.length) return '';
    return `\n  The project cannot be read, so this module was judged as one no tsconfig includes; fix this tsconfig, or one it extends, first:\n${formatMacroDiagnostics(failure)}`;
  };

  /** Cross-file uniqueness over the project plus every module Vite transformed. */
  const macroProjectDiagnostics = (): Diagnostic[] =>
    validateStamps(dedupeStamps([...macroProjectStamps, ...macroBundledStamps.values()]));

  const formatMacroDiagnostics = (diagnostics: readonly Diagnostic[]): string =>
    diagnostics
      .map((d) => `  ${d.location} [${d.code}] ${d.message}${d.related ? ` (see ${d.related})` : ''}`)
      .join('\n');

  /**
   * The module specifier of an import/export that really ships, or undefined
   * when the statement is erased by the compiler (`import type`, a named import
   * whose specifiers are all type-only, `export type …`). A runtime dynamic
   * `import('…')` is a dependency too; a `typeof import('…')` is a type node and
   * never reaches this visitor.
   */
  const runtimeSpecifierOf = (node: import('typescript').Node): import('typescript').Node | undefined => {
    const compiler = tsModule;
    if (!compiler) return undefined;
    if (compiler.isImportDeclaration(node)) {
      const clause = node.importClause;
      if (!clause) return node.moduleSpecifier;
      if (clause.isTypeOnly) return undefined;
      const bindings = clause.namedBindings;
      if (bindings && compiler.isNamedImports(bindings) && bindings.elements.length > 0) {
        // `import { type A, type B } from 'pkg'` is erased; one value binding
        // keeps the module in the graph.
        if (bindings.elements.every((element) => element.isTypeOnly)) return undefined;
      }
      return node.moduleSpecifier;
    }
    if (compiler.isExportDeclaration(node)) {
      if (node.isTypeOnly) return undefined;
      const clause = node.exportClause;
      if (clause && compiler.isNamedExports(clause) && clause.elements.length > 0) {
        if (clause.elements.every((element) => element.isTypeOnly)) return undefined;
      }
      return node.moduleSpecifier;
    }
    if (
      compiler.isCallExpression(node) &&
      node.expression.kind === compiler.SyntaxKind.ImportKeyword &&
      node.arguments.length >= 1
    ) {
      const argument = node.arguments[0];
      return compiler.isStringLiteralLike(argument) ? argument : undefined;
    }
    return undefined;
  };

  /**
   * Records the imports written in a module Vite really transformed. The
   * production graph, not the tsconfig, decides what ships: a module that
   * imports the generated registry or the test runtime puts the codec and the
   * path table into the artifact, and only the graph knows it — including a
   * DYNAMIC `import()`, which loads the same runtime in its own chunk.
   */
  const recordMacroImports = (file: string, sourceFile: import('typescript').SourceFile): void => {
    const compiler = tsModule;
    if (!compiler) return;
    const records: { specifier: string; line: number; column: number }[] = [];
    const visit = (node: import('typescript').Node): void => {
      if (compiler.isImportTypeNode(node)) return;
      const specifier = runtimeSpecifierOf(node);
      if (specifier && compiler.isStringLiteralLike(specifier)) {
        const { line, character } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
        records.push({ specifier: specifier.text, line: line + 1, column: character + 1 });
      }
      compiler.forEachChild(node, visit);
    };
    visit(sourceFile);
    if (records.length) macroImports.set(file, records);
  };

  /**
   * Where a module is imported through a verbatim query (`?raw`, `?url`, …), as
   * `file:line:col`: the copy is not a module of its own, so the coordinate that
   * means something to the author is the import, not the query id.
   */
  const queryImportLocation = (file: string): string | undefined => {
    const target = pathKey(file);
    for (const [importer, records] of macroImports) {
      for (const record of records) {
        const at = record.specifier.indexOf('?');
        if (at < 0 || !SPECIAL_QUERY_RE.test(record.specifier.slice(at))) continue;
        const base = record.specifier.slice(0, at);
        const resolved = isAbsolute(base)
          ? pathKey(base)
          : base.startsWith('.')
            ? resolveRelativeFile(base, importer)
            : // A query import of an installed package (`pkg/Fixture.tsx?raw`)
              // goes through the package's own exports, exactly like Node.
              resolvePackageFile(base, importer);
        if (resolved !== target) continue;
        return `${importer}:${record.line}:${record.column}`;
      }
    }
    return undefined;
  };

  /** True when `specifier` — relative or aliased — denotes the generated registry. */
  const importsRegistry = (specifier: string, file: string): boolean => {
    const registry = registryFile();
    const candidates = [specifier, applyAlias(specifier, resolvedConfig)].filter(
      (candidate): candidate is string => typeof candidate === 'string',
    );
    for (const candidate of candidates) {
      if (!candidate.startsWith('.') && !isAbsolute(candidate)) continue;
      if (isAbsolute(candidate) && pathKey(candidate) === registry) return true;
      const resolved = resolveRelativeFile(candidate, file);
      if (resolved !== undefined && resolved === registry) return true;
    }
    return false;
  };

  /**
   * What a macro-mode PRODUCTION module may import from the package: the strip
   * helper and the read-only selectors. Everything else there is the test
   * runtime - the package root re-exports the codec, the registry API and
   * `testIdProps`, and a CJS entry ships all of it into the artifact.
   */
  const MACRO_PRODUCTION_ALLOWED = /^(?:@playwright-elements|playwright-elements)\/test[iI]ds\/(?:strippable|selectors)$/;
  /** Any other specifier of this package (root included, subpaths included). */
  const PACKAGE_SPECIFIER = /^(?:@playwright-elements\/testids|playwright-elements(?:\/test[iI]ds)?)(?:\/[\w./-]+)?$/;

  /** This package's own directory, canonical (`lib/vite` -> package root). */
  const ownPackageRoot = `${pathKey(resolve(__dirname, '..', '..'))}/`;

  /** The published name: a copy can be installed under ANY directory name. */
  const PACKAGE_MANIFEST_NAME = '@playwright-elements/testids';

  /** Manifests already read, by directory: the module graph asks per module. */
  const packageRoots = new Map<string, string | null>();

  /**
   * The package directory a module belongs to, for EVERY installed copy.
   *
   * `npm install pe-copy@file:…tgz` installs a second, physically different copy
   * of this package under a folder called `pe-copy`; it has the same manifest
   * name and ships the same codec, so `pe-copy/stamp` is the test runtime the
   * production build has to refuse. Matching the directory of the copy the
   * plugin was loaded from let that copy ship with a green build, so the
   * manifest's own `name` decides what belongs to the package.
   */
  const packageRootOf = (file: string): string | undefined => {
    const chain: string[] = [];
    let dir = dirname(file);
    let found: string | null = null;
    for (;;) {
      const known = packageRoots.get(dir);
      if (known !== undefined) {
        found = known;
        break;
      }
      chain.push(dir);
      const manifest = join(dir, 'package.json');
      if (existsSync(manifest)) {
        try {
          const parsed = JSON.parse(readFileSync(manifest, 'utf8')) as { name?: unknown };
          found = parsed.name === PACKAGE_MANIFEST_NAME ? dir : null;
        } catch {
          found = null;
        }
        break;
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    // Every directory below the manifest resolves to the same package.
    for (const entry of chain) packageRoots.set(entry, found);
    return found ?? undefined;
  };

  /** The module name `file` has inside its own copy of the package. */
  const moduleNameIn = (root: string, file: string): string =>
    file.slice(root.length).replace(/^[\\/]/, '').replace(/^lib\//, '').replace(/\.[cm]?[jt]s$/, '');

  /**
   * The package runtime a specifier RESOLVES to, through Vite's `resolve.alias`
   * and the filesystem - not the spelling it was written with. An alias may
   * rename the subpath (`'@stampRuntime' -> '@playwright-elements/testids/stamp'`)
   * or point straight at a file inside the installed package; either way the
   * codec and the path table ship, and matching only the literal text let the
   * production artifact carry the runtime it is supposed to strip.
   */
  const packageRuntimeOf = (
    specifier: string,
    file: string,
  ): { readonly target: string; readonly allowed: boolean } | undefined => {
    const aliased = applyAlias(specifier, resolvedConfig);
    const candidates = aliased === undefined || aliased === specifier ? [specifier] : [specifier, aliased];
    for (const candidate of candidates) {
      if (PACKAGE_SPECIFIER.test(candidate)) {
        return { target: candidate, allowed: MACRO_PRODUCTION_ALLOWED.test(candidate) };
      }
      const looked = isAbsolute(candidate)
        ? candidate
        : candidate.startsWith('.')
          ? resolveRelativeFile(candidate, file)
          : undefined;
      if (looked === undefined) continue;
      const resolved = pathKey(looked);
      const root = packageRootOf(resolved);
      if (root === undefined) continue;
      const module = moduleNameIn(root, resolved);
      return { target: candidate, allowed: module === 'strippable' || module === 'selectors' };
    }
    return undefined;
  };

  /**
   * Alias rules whose replacement lands in this package's runtime.
   *
   * A plain module is only parsed when it looks interesting, and a module that
   * reaches the codec as `@stampRuntime` mentions neither `playwright-elements`
   * nor the registry: the alias itself is the only hint that the text carries a
   * package import, so the hint is collected from the resolved config. A STRING
   * `find` can be searched for in the module text; a RegExp `find`
   * (`{ find: /^@runtime$/, replacement: '@playwright-elements/testids/stamp' }`)
   * has no literal to search for, and skipping it made every plain module
   * uninteresting - the runtime shipped with no auditable import at all. Such a
   * rule makes every plain module worth reading (`pattern`).
   */
  const packageAliasHints = (): { finds: string[]; pattern: boolean } => {
    const finds: string[] = [];
    let pattern = false;
    for (const rule of aliasRulesOf(resolvedConfig)) {
      if (typeof rule.find === 'string') {
        if (packageRuntimeOf(rule.find, root) !== undefined) finds.push(rule.find);
        continue;
      }
      // The replacement is the only thing that says where the alias lands.
      const runtime = packageRuntimeOf(rule.replacement, root);
      if (runtime !== undefined && !runtime.allowed) pattern = true;
    }
    return { finds, pattern };
  };

  /** The file a graph module id denotes, canonical (`\0` and query stripped). */
  const graphFile = (id: string): string => pathKey((id.startsWith('\0') ? id.slice(1) : id).split('?')[0]);

  /**
   * The path a diagnostic shows for a module: relative to the Vite root when it
   * is inside it (`src/App.tsx`), and to the nearest shared ancestor when it is
   * not (`../shared/Stamped.tsx`). A module outside the root is still the
   * bundle's business - `?raw` ships its text all the same - so it needs a name
   * the author can open, not a silently missing line.
   */
  const sourceLabel = (file: string): string => {
    const fromRoot = relative(root, file);
    if (fromRoot === '' || isAbsolute(fromRoot)) return file.split('\\').join('/');
    return fromRoot.split('\\').join('/');
  };

  /**
   * The module name a graph id denotes INSIDE this package (`…/lib/stamp.js` ->
   * `stamp`), in whichever installed copy the module lives.
   *
   * The file has to EXIST. A bundler also hands out ids that merely look like
   * paths - Vite's own `modulepreload-polyfill` arrives as
   * `../../<repo>/packages/testids/vite/modulepreload-polyfill.js`, which
   * walks up to this package's manifest and would be read as the codec. It is
   * Vite's module, not ours, and no file answers at that path.
   */
  const ownModuleName = (id: string): string | undefined => {
    const file = graphFile(id);
    if (!existsSync(file)) return undefined;
    const root = packageRootOf(file);
    if (root === undefined) return undefined;
    const name = moduleNameIn(root, file);
    return name === '' ? undefined : name;
  };

  /**
   * The package modules a production graph may carry: the strip helper, the
   * read-only selectors, and what THOSE import (`attribute`). The closure runs
   * from the allowed entries outward, so the codec importing the helper does not
   * make the codec allowed.
   */
  const allowedPackageModules = (context: HookContext): Set<string> => {
    const allowed = new Set<string>();
    const queue: string[] = [];
    for (const id of context.getModuleIds?.() ?? []) {
      const name = ownModuleName(id);
      if (name !== 'strippable' && name !== 'selectors') continue;
      allowed.add(graphFile(id));
      queue.push(id);
    }
    while (queue.length) {
      const id = queue.pop() as string;
      for (const imported of context.getModuleInfo?.(id)?.importedIds ?? []) {
        if (ownModuleName(imported) === undefined) continue;
        const file = graphFile(imported);
        if (allowed.has(file)) continue;
        allowed.add(file);
        queue.push(imported);
      }
    }
    return allowed;
  };

  /**
   * The coordinate of the import that put `id` into the graph, as the author
   * sees it: the importer's own specifier text, with its line and column. The
   * specifier is resolved through the WHOLE plugin chain, so an import spelled
   * `virtual:stamp-runtime` and resolved by another plugin's `resolveId` is
   * attributed to the line that a reader has to change.
   */
  const importCoordinateOf = async (
    context: HookContext,
    id: string,
  ): Promise<{ importer: string; at: string; specifier: string } | undefined> => {
    const compiler = tsModule;
    if (!compiler) return undefined;
    const target = graphFile(id);
    for (const importer of context.getModuleInfo?.(id)?.importers ?? []) {
      // A package-internal import is attributed to the entry that pulled the
      // package in, which is reported on its own.
      if (ownModuleName(importer) !== undefined) continue;
      const file = graphFile(importer);
      if (!isAbsolute(file) || !SOURCE_RE.test(file) || !existsSync(file)) continue;
      let text: string;
      try {
        text = readFileSync(file, 'utf8');
      } catch {
        continue;
      }
      const sourceFile = parseModule(compiler, file, text);
      const sites: { specifier: string; start: number }[] = [];
      const visit = (node: import('typescript').Node): void => {
        const specifier = runtimeSpecifierOf(node);
        if (specifier && compiler.isStringLiteralLike(specifier)) {
          sites.push({ specifier: specifier.text, start: specifier.getStart(sourceFile) });
        }
        compiler.forEachChild(node, visit);
      };
      visit(sourceFile);
      for (const site of sites) {
        let resolved: string | undefined;
        try {
          resolved = (await context.resolve?.(site.specifier, file, { skipSelf: true }))?.id;
        } catch {
          continue;
        }
        if (resolved === undefined || graphFile(resolved) !== target) continue;
        const { line, character } = sourceFile.getLineAndCharacterOfPosition(site.start);
        return { importer: file, at: `${file}:${line + 1}:${character + 1}`, specifier: site.specifier };
      }
    }
    return undefined;
  };

  /**
   * The package runtime the production graph really contains.
   *
   * The specifier audit above judges what the source SAYS, and a resolution is
   * not text: a RegExp alias and another plugin's `resolveId` both put the codec
   * in the graph while the import site spells something the package is never
   * named in. `getModuleIds` is the only evidence that covers every route into
   * the graph, and the importer's own import statement is what names the file
   * the author has to change.
   */
  const graphRuntimeImports = async (context: HookContext, reported: ReadonlySet<string>): Promise<string[]> => {
    if (typeof context.getModuleIds !== 'function') return [];
    const allowed = allowedPackageModules(context);
    const lines: string[] = [];
    const seen = new Set<string>();
    for (const id of context.getModuleIds()) {
      const name = ownModuleName(id);
      if (name === undefined) continue;
      const file = graphFile(id);
      // Only a source module can carry the codec: a `?raw` copy of the package
      // manifest is data, not the runtime, and the same file can appear under
      // several interop ids.
      if (!SOURCE_RE.test(file) || allowed.has(file) || seen.has(file)) continue;
      seen.add(file);
      // The path the author can recognise: relative to the Vite root when the
      // module is on the same drive (a second copy is
      // `node_modules/pe-copy/lib/stamp.js`), and to the package root otherwise.
      const fromRoot = relative(root, file);
      const rel = (
        fromRoot === '' || isAbsolute(fromRoot) ? relative(packageRootOf(file) ?? ownPackageRoot.slice(0, -1), file) : fromRoot
      )
        .split('\\')
        .join('/');
      const site = await importCoordinateOf(context, id);
      if (site) {
        // The specifier audit already spoke for this import: one site, one line.
        if (reported.has(`${site.importer}|${site.specifier}`)) continue;
        lines.push(
          `  ${site.at} [MACRO_RUNTIME_IMPORT] ${JSON.stringify(site.specifier)} resolves to the package runtime (${rel}), so the codec and the path table ship with the page and an ID is rendered by code the build cannot strip; import "@playwright-elements/testids/strippable" for omitTestIdAttribute and keep the stamp, the registry and the builders in the test lane`,
        );
        continue;
      }
      lines.push(
        `  [MACRO_RUNTIME_IMPORT] the production graph contains ${rel}, part of the package runtime, and no import site in the project leads to it; import "@playwright-elements/testids/strippable" for omitTestIdAttribute and keep the stamp, the registry and the builders in the test lane`,
      );
    }
    return lines;
  };

  /** transform() body for macro mode: validate + inject (dev/E2E) or strip (production). */
  const macroTransform = (ctx: HookContext, text: string, id: string, refreshed = false): TransformResult | null => {
    if (!tsModule) return null;
    // TypeScript reads a file without its byte-order mark; the comparison and the edits need the same text.
    const code = text.replace(/^\uFEFF/, '');
    const jsx = isMacroModuleId(id);
    if (!jsx && !isMacroScriptId(id)) return null;
    const file = pathKey(id.split('?')[0]);
    const strip = macroStrip();
    if (!jsx) {
      // A plain module holds no stamp, but it can call the forwarding helper or
      // import the registry/test runtime. Modules that mention neither cost a
      // string test, not a parse.
      const registryName = registryFile().split('/').pop() ?? '';
      // A specifier may say nothing: only its alias knows it is the runtime.
      const hints = packageAliasHints();
      const interesting =
        code.includes(FORWARD_HELPER_NAME) ||
        code.includes('playwright-elements') ||
        (registryName !== '' && code.includes(registryName)) ||
        hints.finds.some((find) => code.includes(find)) ||
        // A RegExp alias cannot be searched for, so a module whose only hint is
        // one (`export { stampId } from '@runtime'`) is read instead.
        hints.pattern;
      if (!interesting) return null;
      // Its runtime default cannot see the lane, so the plugin writes the
      // decision into the helper call here as well. The rewrite uses the
      // PROGRAM's source file and checker: a fresh parse has no symbols, and
      // matching the callee by text is what injected the lane's arguments into
      // a local parameter that merely spelled an imported alias.
      const sourceFile = parseModule(tsModule, file, code);
      recordMacroImports(file, sourceFile);
      let known = macroFiles.get(file);
      if (known && known.sourceFile.text !== code && changedOnDisk(file, known.sourceFile)) {
        analyzeMacroProject();
        known = macroFiles.get(file);
      }
      const checked = known && known.sourceFile.text === code ? { sourceFile: known.sourceFile, checker: known.checker } : undefined;
      const helperPlan = helperEdits(tsModule, code, attribute, strip, checked);
      if (helperPlan.length === 0) return null;
      const forced = applyEdits(code, helperPlan);
      return { code: forced, map: lineShiftMap(code, forced, helperPlan, file) };
    }
    let entry = macroFiles.get(file);
    if (entry && entry.sourceFile.text !== code && changedOnDisk(file, entry.sourceFile)) {
      // Dev: the module changed after `buildStart`, so the project analysis (and
      // with it every checker) has to reflect the current text.
      analyzeMacroProject();
      entry = macroFiles.get(file);
    } else if (!entry) {
      // A module created after `buildStart` is not in the program yet: the
      // project has to be re-read before it can be called out-of-project. Asked
      // on every request: a tsconfig edit alone can include the module.
      if (joinsProject(file)) {
        analyzeMacroProject();
        entry = macroFiles.get(file);
      }
    }
    const current = entry && entry.sourceFile.text === code ? entry : undefined;
    const sourceFile = current ? current.sourceFile : parseJsxModule(tsModule, file, code);
    recordMacroImports(file, sourceFile);
    // Without the owning subproject's checker a keyed stamp fails MACRO_ANALYSIS
    // — an unverified key is never accepted silently — and a stamp in a file no
    // tsconfig includes cannot be in the registry at all.
    const checker = current?.checker;
    const forward = current?.forward ?? (forwardEntries.entries.length ? 'unread' : undefined);
    // The module's records name it as the project's do, or its own stamps would be a second site of each path.
    const site = (entry?.listed ?? file).replace(/\\/g, '/');
    const result = transformMacroModule(tsModule, code, site, attribute, strip, sourceFile, checker, current !== undefined, forward);
    macroAnalyzed.add(file);
    // A served test file ships nowhere, and its mocks write and forward the
    // attribute on purpose; a build that bundles one still judges it whole.
    const served = macroCommand === 'serve' && isTestFile(file);
    const errors = served ? result.errors.filter(({ code }) => code !== 'RAW_ATTRIBUTE' && code !== 'UNSAFE_SPREAD') : result.errors;
    // A key's type, another declaration of the path or the tsconfig may have been
    // fixed since the analysis, and nothing asks for those files again.
    const outdated = (): boolean => {
      if (refreshed || !projectChanged()) return false;
      analyzeMacroProject();
      return true;
    };
    if (errors.length) {
      // The analysis holds another text of the module, or none: it was asked for above.
      if (current && outdated()) return macroTransform(ctx, text, id, true);
      ctx.error(
        '[playwright-elements/testids] macro build failed:\n' +
          formatMacroDiagnostics(errors) +
          (current ? '' : outdatedNote(file, entry?.sourceFile, errors)),
      );
    }
    // Cross-file uniqueness has to be judged against the CURRENT text: in dev a
    // duplicate added after `buildStart` must fail on the next request, and
    // removing it must clear the failure without a restart.
    const own = `${site}:`;
    // A module DELETED in dev is never transformed again: its records would
    // otherwise keep declaring a path that another file is now free to take.
    // A module the PROJECT analysis owns is re-read on every edit, so its
    // bundled record is the PREVIOUS text: after two files are edited at once
    // and the second one is requested first, that stale copy was reported as
    // the other declaration of the path the file had just released (a
    // DUPLICATE_PATH pointing at text the file no longer contains).
    for (const [key, stamp] of macroBundledStamps) {
      const owner = stamp.location.replace(/:\d+:\d+$/, '');
      if (!existsSync(owner) || macroFiles.has(pathKey(owner))) macroBundledStamps.delete(key);
    }
    // The index answers for the project's own files. A conflict, or a bundled
    // module from outside the project, takes the full pass, which also writes
    // the diagnostics.
    if (macroBundledStamps.size > 0 || !macroStampIndex.accepts(site, result.stamps)) {
      const others = [...macroProjectStamps, ...macroBundledStamps.values()].filter((stamp) => !stamp.location.startsWith(own));
      const duplicates = validateStamps(dedupeStamps([...others, ...result.stamps]));
      if (duplicates.length) {
        if (outdated()) return macroTransform(ctx, text, id, true);
        ctx.error(
          '[playwright-elements/testids] macro build failed:\n' +
            formatMacroDiagnostics(duplicates) +
            '\n  One semantic path has exactly one declaration site in the whole project; this verdict reflects the module as it is now.',
        );
      }
    }
    for (const [key, stamp] of macroBundledStamps) {
      // A module's records are replaced WHOLE on every transform: a stamp
      // renamed or removed in dev must not keep declaring its old path, or the
      // next file that takes the freed path is refused as a duplicate pointing
      // at text the first file no longer contains.
      if (stamp.location.startsWith(own)) macroBundledStamps.delete(key);
    }
    const tokens = new Set<string>();
    for (const stamp of result.stamps) {
      tokens.add(stamp.dynamic ? `${STAMP_VALUE_PREFIX}${stamp.path}@` : encodeStampValue(stamp.path));
      macroBundledStamps.set(`${stamp.path}|${stamp.location}`, stamp);
    }
    macroTokensByFile.set(file, tokens);
    if (result.code === null) return null;
    return { code: result.code, map: lineShiftMap(code, result.code, result.edits ?? [], file) };
  };

  /**
   * True when the artifact really CALLS the stamp.
   *
   * A visible label that spells `testIdProps(example)` is a string literal, and
   * a `?raw` copy of a source file is text data: neither is a call, and the old
   * textual regex failed the production build on both. Only an identifier or a
   * property access actually invoked counts.
   */
  const macroCallSurvives = (text: string): boolean => {
    if (!text.includes('testIdProps')) return false;
    if (tsModule === undefined) return /\btestIdProps\s*\(/.test(text);
    const sf = tsModule.createSourceFile('chunk.js', text, tsModule.ScriptTarget.Latest, true, tsModule.ScriptKind.JS);
    let called = false;
    const visit = (node: import('typescript').Node): void => {
      if (called) return;
      if (tsModule!.isCallExpression(node)) {
        const callee = node.expression;
        if (
          (tsModule!.isIdentifier(callee) && callee.text === 'testIdProps') ||
          (tsModule!.isPropertyAccessExpression(callee) && callee.name.text === 'testIdProps')
        ) {
          called = true;
          return;
        }
      }
      tsModule!.forEachChild(node, visit);
    };
    visit(sf);
    return called;
  };

  /** Scans one bundle in a stripping (production) macro build and sanitizes its maps. */
  const macroBundlePass = (ctx: HookContext | undefined, bundle: Record<string, unknown>): void => {
    const strip = macroStrip();
    const retainedTokens = scanMacroTokens();
    const hits: string[] = [];
    for (const item of Object.values(bundle)) {
      const chunk = item as { fileName?: string; code?: unknown; source?: unknown; map?: MapLike | null };
      if (!chunk || typeof chunk !== 'object') continue;
      if (strip && chunk.map) applyMapSanitizing(chunk.map);
      if (typeof chunk.fileName === 'string' && /\.map$/i.test(chunk.fileName) && strip) {
        if (typeof chunk.source === 'string') {
          try {
            const map = JSON.parse(chunk.source) as MapLike;
            if (applyMapSanitizing(map)) chunk.source = JSON.stringify(map);
          } catch { /* not a JSON map */ }
        } else if (chunk.source instanceof Uint8Array) {
          try {
            const map = JSON.parse(new TextDecoder().decode(chunk.source)) as MapLike;
            if (applyMapSanitizing(map)) chunk.source = new TextEncoder().encode(JSON.stringify(map));
          } catch { /* not a JSON map */ }
        }
      }
      if (typeof chunk.code === 'string' && chunk.code.includes('sourceMappingURL=data:') && strip) {
        chunk.code = sanitizeInlineMaps(chunk.code);
      }
      if (!strip) continue;
      const texts = [typeof chunk.code === 'string' ? chunk.code : undefined, typeof chunk.source === 'string' ? chunk.source : undefined];
      const name = typeof chunk.fileName === 'string' ? chunk.fileName : '(asset)';
      for (const text of texts) {
        if (!text) continue;
        for (const token of retainedTokens(text)) hits.push(`  RETAINED_TEST_ID: "${token}" survives in ${name}`);
        if (macroCallSurvives(text)) {
          hits.push(`  UNSTRIPPED_MACRO: a testIdProps(...) call survives in ${name}; the module was not transformed (unanalyzed import or query copy)`);
        }
      }
    }
    // The attribute name itself is prohibited: a `data-testid` literal that no
    // stamp wrote (a public/ page, an object spread under a computed key, an
    // HTML string) ships to production and no stamp scan can see it.
    if (strip) hits.push(...retainedAttribute(bundle));
    if (hits.length && ctx) {
      ctx.error(
        `[playwright-elements/testids] macro production build failed:\n${[...new Set(hits)].join('\n')}\n  ` +
          'A stamp reached the artifact although the analysis planned to remove it. Import the module normally (no ?raw/?url query) so the macro transform sees it. A raw attribute (JSX, an object spread the analysis could not read, or a public/ file Vite copies) also lands here: the attribute is the stamp\'s job, never a literal.',
      );
    }
  };

  return {
    name: 'playwright-elements-testids',
    enforce: 'pre',
    /**
     * The lane flag as a module, not an environment read. Only the copy of
     * `./flag` that `strippable` imports is redirected: a module of its own
     * named `./flag` keeps its meaning, and the package's own file is resolved
     * by path, so nothing in the consumer's project has to change.
     */
    resolveId(source, importer) {
      if (importer === undefined) return null;
      if (source !== './flag' && source !== './flag.js') return null;
      const from = pathKey(importer.split('?')[0]);
      if (!isOwnStrippable(from)) return null;
      return flagVariant(from, macroStrip());
    },
    apply(_config, env) {
      // Macro mode serves in dev AND build: dev/E2E inject the attribute,
      // production strips it (PE_TESTIDS overrides, see macroStrip).
      macroCommand = env.command;
      return true;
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
      if (!macroStrip()) return html;
      const macroFound = findHtmlAttribute(html, attribute);
      if (!macroFound) return html;
      const before = html.slice(0, macroFound.index);
      const line = before.split('\n').length;
      const column = before.lastIndexOf('\n') === -1 ? macroFound.index + 1 : macroFound.index - before.lastIndexOf('\n');
      throw new Error(
        `[playwright-elements/testids] macro production build failed:\n  index.html:${line}:${column} RAW_ATTRIBUTE: "${macroFound.spelling}" is written in the HTML entry; in macro mode set test IDs from the testIdProps JSX stamp, which the build strips, or remove the attribute`,
      );
    },
    async buildStart() {
      lastBundles.clear();
      macroAnalyzed.clear();
      macroTokensByFile.clear();
      macroBundledStamps.clear();
      tsModule = await loadTypescript();
      // The generator judges the whole project, so the transformer must too:
      // a duplicate path in two files, a leaf/branch conflict, or a stamp in a
      // file the bundle never imports fails here in BOTH lanes (PE_TESTIDS on
      // and off), not only in production.
      const diagnostics = analyzeMacroProject();
      const projectErrors = [...diagnostics, ...macroProjectDiagnostics()];
      if (projectErrors.length) {
        this.error(
          '[playwright-elements/testids] macro build failed:\n' +
            formatMacroDiagnostics(projectErrors) +
            '\n  The macro analyzer judges the whole project (every referenced tsconfig), exactly like `generate-registry generate`.',
        );
      }
      if (macroStrip()) scanPublicDir('macro');
    },
    /**
     * The plan must reflect the file as it is now. In dev a module changes
     * between requests while `buildStart` already ran, and returning the startup
     * plan handed Vite the old text; the on-disk content decides instead.
     */
    async transform(code, id) {
      return macroTransform(this, code, id);
    },
    /**
     * Every module Vite really built must have been analysed. A module the import
     * walk cannot see (a query import, an injected import) would otherwise ship
     * untransformed, so the strict build fails instead. A verbatim query id
     * (`?raw`, `?url`, `?inline`, `?worker`) is reported even when the plain file
     * was analysed: the raw copy ships unstripped.
     */
    async buildEnd() {
      // A module outside the tsconfig can only be judged once Vite transformed
      // it: fold those records into the project-wide verdict here.
      const crossFile = macroProjectDiagnostics();
      if (crossFile.length) {
        this.error('[playwright-elements/testids] macro build failed:\n' + formatMacroDiagnostics(crossFile));
      }
      // The production graph may not depend on the generated registry or on
      // the test runtime: either import keeps the codec and the path table in
      // the artifact and renders an ID production is meant to strip.
      if (macroStrip()) {
        const dependencies: string[] = [];
        const reported = new Set<string>();
        for (const [file, imports] of macroImports) {
          for (const record of imports) {
            const at = `${file}:${record.line}:${record.column}`;
            const runtime = packageRuntimeOf(record.specifier, file);
            const resolved = runtime && runtime.target !== record.specifier ? ` (aliased to ${JSON.stringify(runtime.target)})` : '';
            if (runtime && !runtime.allowed) {
              dependencies.push(
                `  ${at} [MACRO_RUNTIME_IMPORT] ${JSON.stringify(record.specifier)}${resolved} keeps the test runtime in the production graph; import "@playwright-elements/testids/strippable" for omitTestIdAttribute (the only package runtime a production module needs) and keep the stamp, the registry and the builders in the test lane`,
              );
              reported.add(`${file}|${record.specifier}`);
            } else if (importsRegistry(record.specifier, file)) {
              dependencies.push(
                `  ${at} [MACRO_REGISTRY_IMPORT] the generated registry is imported here, so the codec and the path table ship and an ID is rendered at runtime; the registry is the typed mirror of the JSX stamps, not an application dependency - import it in tests only`,
              );
              reported.add(`${file}|${record.specifier}`);
            }
          }
        }
        // What the source SAYS is not what the build RESOLVES: an alias with a
        // RegExp `find` and another plugin's `resolveId` both reach the codec
        // through a specifier the audit cannot read. The module graph is the
        // last word on what shipped.
        dependencies.push(...(await graphRuntimeImports(this, reported)));
        if (dependencies.length) {
          this.error(
            '[playwright-elements/testids] macro production build failed:\n' +
              dependencies.join('\n') +
              '\n  Production emits no test IDs; the registry and the test runtime belong to the test lane.',
          );
        }
      }
      // A query copy (`?raw`, `?url`, …) ships the module TEXT, so a stamp in
      // it is data: the artifact carries the source and the path the build
      // exists to strip, and no transform ever saw it. The macro callee is an
      // ambient global with no import to trace, so a CALL to it is the marker
      // here - a visible label that spells `testIdProps(example)` is text, not
      // a call, and passes; a `?raw` copy of a marker-free module keeps Vite's
      // semantics.
      if (macroStrip() && typeof this.getModuleIds === 'function') {
        const verbatim: string[] = [];
        for (const id of this.getModuleIds()) {
          if (!SPECIAL_QUERY_RE.test(id)) continue;
          const file = pathKey(id.split('?')[0]);
          if (!SOURCE_RE.test(file) || /\.d\.[cm]?ts$/.test(file)) continue;
          // A module OUTSIDE the Vite root is still part of the artifact when
          // it is imported with `?raw` (`../../shared/Stamped.tsx?raw`): the
          // copy ships verbatim like any other, so the root is not the
          // boundary of what this build must refuse. Neither is an installed
          // package: `import '@demo/shared-widget/Fixture.tsx?raw'` puts that
          // dependency's source - stamp call and path included - in the
          // bundle, and the graph walk never reads it as a module.
          if (!existsSync(file)) continue;
          let text = '';
          try {
            text = readFileSync(file, 'utf8');
          } catch {
            continue;
          }
          if (tsModule && hasTestIdMarkers(tsModule, file, text, attribute, true)) {
            const query = id.slice(id.indexOf('?'));
            const sight = queryImportLocation(file);
            verbatim.push(
              `  ${sight ? `${sight} ` : ''}[UNANALYZED_MODULE] ${sourceLabel(file)}${query} ships verbatim, so its stamp source and path reach the artifact; import the module normally, or drop the query`,
            );
          }
        }
        if (verbatim.length) {
          this.error(
            '[playwright-elements/testids] macro production build failed:\n' +
              [...new Set(verbatim)].sort().join('\n') +
              '\n  UNANALYZED_MODULE: a ?raw/?url/?inline copy is never transformed, so a module that declares a stamp cannot be shipped as text.',
          );
        }
      }
      if (typeof this.getModuleIds !== 'function') return;
      const orphans: string[] = [];
      for (const id of this.getModuleIds()) {
        if (!isMacroModuleId(id)) continue;
        const file = pathKey(id.split('?')[0]);
        const rel = relative(root, file);
        if (!rel || rel.startsWith('..') || isAbsolute(rel)) continue;
        if (!existsSync(file) || macroAnalyzed.has(file)) continue;
        orphans.push(rel.split('\\').join('/'));
      }
      if (orphans.length) {
        this.error(
          `[playwright-elements/testids] UNANALYZED_MODULE: macro build bundled TSX modules the analysis could not read: ${orphans.sort().join(', ')}. ` +
            'Import the module normally (a ?raw/?url/?inline query copy ships verbatim and cannot be transformed).',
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
        macroBundlePass(this, bundle);
      },
    },
    writeBundle(this: HookContext, options, bundle) {
      if (macroStrip()) {
        const dir = options.dir ?? join(root, 'dist');
        const retainedTokens = scanMacroTokens();
        const hits: string[] = [];
        for (const item of Object.values(bundle)) {
          const chunk = item as { fileName?: string };
          if (!chunk.fileName || /\.map$/i.test(chunk.fileName)) continue;
          const written = join(dir, chunk.fileName);
          if (!existsSync(written)) continue;
          const text = readFileSync(written, 'utf8');
          for (const token of retainedTokens(text)) hits.push(`  RETAINED_TEST_ID: "${token}" reaches the emitted ${chunk.fileName}`);
          if (macroCallSurvives(text)) hits.push(`  UNSTRIPPED_MACRO: a testIdProps(...) call reaches the emitted ${chunk.fileName}`);
        }
        if (hits.length) {
          this.error(`[playwright-elements/testids] macro production build failed:\n${[...new Set(hits)].join('\n')}`);
        }
      }
      // Map sanitizing on disk, same as the strict lane.
      const dir = options.dir ?? join(root, 'dist');
      for (const item of Object.values(bundle)) {
        const chunk = item as { fileName?: string; map?: unknown };
        if (!chunk.fileName) continue;
        const written = join(dir, chunk.fileName);
        if (!existsSync(written)) continue;
        if (/\.(?:[cm]?js|css)$/.test(chunk.fileName)) {
          const code = readFileSync(written, 'utf8');
          if (macroStrip() && code.includes('sourceMappingURL=data:')) {
            const sanitized = sanitizeInlineMaps(code);
            if (sanitized !== code) writeFileSync(written, sanitized);
            continue;
          }
        }
        if (!chunk.map || !macroStrip()) continue;
        const mapFile = written + '.map';
        if (!existsSync(mapFile)) continue;
        try {
          const map = JSON.parse(readFileSync(mapFile, 'utf8')) as MapLike;
          if (applyMapSanitizing(map)) writeFileSync(mapFile, JSON.stringify(map));
        } catch { /* not a JSON map */ }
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
      for (const bundle of lastBundles) macroBundlePass(this, bundle);
    },
  };
};
