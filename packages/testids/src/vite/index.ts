/**
 * Vite adapter for @playwright-elements/testids (node-only entry point).
 *
 * `testIdsPlugin({ strip: 'strict' })` removes test-ID code from production
 * bundles at the AST level, BEFORE JSX lowering (`enforce: 'pre'`):
 * supported `testIdProps` JSX spreads, `testIdValue` attribute bindings,
 * `defineTestId`/`defineTestIdScope` declarations, the bindings removed stamps
 * alone read, and the imports left unused by that. Everything else (onClick,
 * key, ref, ARIA, other spreads, their order) is preserved.
 *
 * The strict contract is deliberately narrow - only shapes that can be proven
 * reliably are transformed; everything else fails the build with a
 * `file:line:col` diagnostic instead of being guessed at:
 *
 * - A stamp is `{...testIdProps(id)}` / `{...testIdProps(id, attr)}` (attr must
 *   equal the configured attribute) or `attr={testIdValue(id)}`. The helpers
 *   are recognized BY SYMBOL through the package's imports: a local same-name
 *   helper proves nothing. The ID must be a literal, a `defineTestId`
 *   declaration, a member of the generated registry (recognized by symbol) or
 *   of a proven hand-written registry, or a factory call whose origin is one of
 *   those. A key inside a factory call must be a primitive literal or a local
 *   binding/parameter of a primitive type - anything else (property reads,
 *   calls, templates, conditionals, operators, writes) is `SIDE_EFFECT`: the
 *   stamp is removed in production only, so an effect inside it would run in
 *   the E2E lane alone. Compute the key into a `const` before the element
 *   instead; that computation then runs in BOTH modes.
 * - A raw `data-testid` (or configured) attribute in JSX, an attribute key
 *   inside a statically readable JSX spread, a runtime-computed key, a
 *   reassignable spread object, or a post-declaration write with an unknown
 *   key into a spread object is `RAW_ATTRIBUTE`. An opaque spread the analysis
 *   cannot read (`{...props}`, a helper result) is allowed through - property
 *   forwarding is legitimate - and the emitted artifacts are scanned for the
 *   attribute name instead (`RETAINED_ATTRIBUTE`).
 * - A test ID used in business logic is `TESTID_IN_BUSINESS_CODE`.
 * - Flag priority matches the runtime emitter: PE_TESTIDS=on keeps the
 *   attributes even in a production build (E2E lane); PE_TESTIDS=off strips
 *   even in dev; otherwise stripping applies to `vite build` only.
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
import { makeHelperResolver, unwrapped } from '../cli/resolve';
import { DECLARATION_MODULES, GENERATOR_HEADER } from '../cli/model';
import { resolveProject } from '../cli/scan';
import { loadTypescript, type Ts } from '../cli/tsload';
import { encodeStampValue, STAMP_VALUE_PREFIX, TEST_ID_MACRO_NAME } from '../stamp';
import { analyzeProject } from '../cli/analyze';
import { analyzeStamps, dedupeStamps, findSpreadMutation, FORWARD_HELPER_NAME, validateStamps, type StampRecord } from '../cli/stamps';
import type { Diagnostic } from '../cli/diagnostics';
import { forceHelperModule, isMacroModuleId, isMacroScriptId, parseJsxModule, parseModule, transformMacroModule } from './macro';
import { danglingDiagnostic, findDanglingReferences } from './dangling';
import { expandBuildTimeImports } from './expand';
import { findHtmlAttribute, scanHtmlScripts } from './html';
import { applyMapSanitizing, sanitizeInlineMaps, type MapLike } from './maps';
import { pathKey } from './paths';
import { makeCarriesTestId, makeGeneratedRegistryRoot, makeHandwrittenRegistryChecker, makeStampProver, plainDataValue, rootIdentifierOf, staticKeyName } from './prove';
import { makeCanonical } from './symbols';
import { testIdPathToValue } from '../builder';

export { sanitizeInlineMaps } from './maps';

/** Options for {@link testIdsPlugin}. */
export interface TestIdsPluginOptions {
  /**
   * `strip: 'strict'` removes all supported test-ID code and metadata in
   * build mode and fails on anything it cannot be proven safe to remove.
   */
  readonly strip?: 'strict';
  /**
   * `macro: true` enables macro mode: the reserved `testIdProps` JSX stamp is
   * the single source of test ID declaration. The plugin rewrites each stamp
   * in dev/E2E builds to the shared runtime (one `data-testid` attribute) and
   * removes it at the AST level before JSX lowering in production builds.
   * Invalid stamp forms fail the build with `file:line:col` in both lanes.
   * The plugin applies in serve AND build when macro mode is on.
   */
  readonly macro?: boolean;
  /** Test ID attribute to police (default `data-testid`). */
  readonly attribute?: string;
  /**
   * `verify: 'artifacts'` (default in `strip: 'strict'`) scans the emitted chunks
   * for test IDs the analysis planned to remove and fails the build with
   * `RETAINED_TEST_ID` when one survives. `'off'` skips the scan - use it only
   * when a literal collision with your own data cannot be renamed.
   */
  readonly verify?: 'artifacts' | 'off';
  /**
   * Macro mode only: path of the registry `generate-registry --macro` writes,
   * relative to the Vite root (default `src/testIds/registry.generated.ts`).
   *
   * The generated registry is the typed mirror of the stamps, not a runtime
   * dependency of the application: in macro mode a module that imports it fails
   * the production build, because the import ships the codec and the path table
   * into the artifact and renders an ID that production is supposed to strip.
   */
  readonly registry?: string;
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
  buildEnd(this: HookContext): Promise<void>;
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
export const testIdsPlugin = (options: TestIdsPluginOptions = {}): TestIdsVitePlugin => {
  const attribute = options.attribute ?? 'data-testid';
  if (!ATTRIBUTE_RE.test(attribute)) {
    throw new Error(`[playwright-elements/testids] invalid test ID attribute: ${attribute}`);
  }
  const strict = options.strip === 'strict';
  const macro = options.macro === true;
  const verifyArtifacts = (options.verify ?? 'artifacts') === 'artifacts';
  if (macro && attribute !== 'data-testid') {
    // The reserved JSX stamp has no attribute argument: the transform can only
    // inject the value it was written for. Accepting `attribute` here built a
    // project whose registry declared `testIdAttribute` while the E2E lane
    // stamped `data-testid` - the parameter was silently ignored.
    throw new Error(
      `[playwright-elements/testids] macro mode always stamps data-testid, so the "attribute" option cannot be ${JSON.stringify(attribute)}; drop it (or set it to 'data-testid'), or use testIdsPlugin({ strip: 'strict' }) which honours custom attributes`,
    );
  }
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
    }
  >();
  /** Every stamp declared in the project, deduplicated by declaration site. */
  let macroProjectStamps: StampRecord[] = [];
  /**
   * Imports written in modules Vite really transformed, with their coordinates:
   * the production graph must not depend on the generated registry or on the
   * test runtime, and only the graph (not the tsconfig) knows what ships.
   */
  const macroImports = new Map<string, { specifier: string; line: number; column: number }[]>();
  /** Modules already re-read once because `buildStart` had not seen them. */
  const macroUnknownModules = new Set<string>();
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
  let macroTokens = new Set<string>();
  const rebuildMacroTokens = (): void => {
    const union = new Set<string>();
    for (const tokens of macroTokensByFile.values()) for (const token of tokens) union.add(token);
    macroTokens = union;
  };
  /** Production lane in macro mode: PE_TESTIDS=off strips even in dev, =on keeps even in build; else build strips. */
  const macroStrip = (): boolean => {
    const pe = process.env.PE_TESTIDS;
    if (pe === 'off') return true;
    if (pe === 'on') return false;
    return macroCommand === 'build';
  };

  let root = process.cwd();
  /** Absolute path of the registry `generate-registry --macro` writes. */
  const registryFile = (): string => pathKey(resolve(root, options.registry ?? 'src/testIds/registry.generated.ts'));
  /** The TS module cached by the last analysis; `buildEnd` reuses it for the structural marker scan. */
  let tsModule: Ts | undefined;
  let results = new Map<string, FileResult>();
  let resolvedConfig: ViteConfigLike | undefined;
  let analyzedFiles = new Set<string>();
  let analyzedText = new Map<string, string>();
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
    // A script `src` of an HTML page resolves like a URL against the page:
    // `extra/side.ts` is page-relative even without `./` (the browser loads
    // it, so Vite bundles it). Module specifiers inside a .ts file keep the
    // TS rule instead: a bare specifier there is a package import.
    if (/\.html?$/i.test(containingFile)) {
      const target = pathKey(dirname(containingFile), bare);
      for (const candidate of [target, ...PROBE_EXTENSIONS.map((ext) => target + ext), ...PROBE_INDEX_SUFFIXES.map((suffix) => target + suffix)]) {
        if (SOURCE_RE.test(candidate) && existsSync(candidate)) return pathKey(candidate);
      }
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
   * This is the graph boundary: whatever Vite will build is what gets
   * analysed - including a module that tsconfig `include` never mentions -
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
    tsModule = ts;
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
      /**
       * Scans one parsed module for HTML string literals that reach an HTML
       * sink - directly, or through a direct local const
       * (`const markup = '<p data-testid=..>'; el.insertAdjacentHTML('beforeend', markup)`).
       * `textContent` is a text sink and is not reported.
       */
      const scanHtmlSinksInModule = (
        sf: import('typescript').SourceFile,
        report: (lit: import('typescript').Node) => void,
      ): void => {
        const constLiterals = new Map<string, import('typescript').Node[]>();
        const collectConstLiterals = (node: import('typescript').Node): void => {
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
          ts.forEachChild(node, collectConstLiterals);
        };
        collectConstLiterals(sf);
        const reported = new Set<import('typescript').Node>();
        const reportLiteral = (lit: import('typescript').Node): void => {
          if (reported.has(lit)) return;
          reported.add(lit);
          if (
            (ts.isStringLiteral(lit) || ts.isNoSubstitutionTemplateLiteral(lit) || ts.isTemplateHead(lit) || ts.isTemplateMiddle(lit) || ts.isTemplateTail(lit)) &&
            findHtmlAttribute((lit as unknown as { text: string }).text, attribute) !== undefined
          ) {
            report(lit);
          }
        };
        const scanLiterals = (node: import('typescript').Node): void => {
          if (
            ts.isStringLiteral(node) ||
            ts.isNoSubstitutionTemplateLiteral(node) ||
            ts.isTemplateHead(node) ||
            ts.isTemplateMiddle(node) ||
            ts.isTemplateTail(node)
          ) {
            if (atHtmlSink(ts, node)) reportLiteral(node);
            ts.forEachChild(node, scanLiterals);
            return;
          }
          if (ts.isIdentifier(node)) {
            const lits = constLiterals.get(node.text);
            if (lits && atHtmlSink(ts, node)) {
              for (const lit of lits) reportLiteral(lit);
            }
          }
          ts.forEachChild(node, scanLiterals);
        };
        scanLiterals(sf);
      };
      for (const { html, inline } of inlineScripts) {
        const rel = relative(root, html.path).split('\\').join('/');
        const inlineSource = ts.createSourceFile(`${rel}#inline`, inline.body, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
        scanHtmlSinksInModule(inlineSource, (lit) => {
          const found = findHtmlAttribute((lit as unknown as { text: string }).text, attribute);
          if (!found) return;
          const pos = inline.start + lit.getStart(inlineSource) + 1 + found.index;
          const before = html.text.slice(0, pos);
          const line = before.split('\n').length;
          const column = pos - before.lastIndexOf('\n');
          errors.push({
            file: html.path,
            pos,
            loc: `${rel}:${line}:${column}`,
            message: `RETAINED_ATTRIBUTE: "${found.spelling}" is written into HTML by an inline module script of the HTML entry (directly or through a local const), and a strict build serves no test attributes; remove it there, or set it from a stamp that the build strips`,
          });
        });
      }
      // Regular modules get the same scan with source coordinates, so the
      // diagnostic points at the module, not only at the emitted chunk.
      for (const [file, source] of sources) {
        scanHtmlSinksInModule(source, (lit) => {
          const found = findHtmlAttribute((lit as unknown as { text: string }).text, attribute);
          if (!found) return;
          const pos = lit.getStart(source) + found.index;
          errors.push({
            file,
            pos,
            message: `RETAINED_ATTRIBUTE: "${found.spelling}" is written into HTML by a module string literal that reaches an HTML sink (directly or through a local const), and a strict build serves no test attributes; remove it there, or set it from a stamp that the build strips`,
          });
        });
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

    const proveCtx = {
      ts,
      checker,
      generatorHeader: GENERATOR_HEADER,
      unwrapped: (expression: import('typescript').Expression) => unwrapped(ts, expression),
      resolveHelper,
      canonical,
      isGeneratedRegistryRoot: undefined as unknown as (expression: import('typescript').Expression) => boolean,
      chainRootsAtHandwrittenRegistry: undefined as unknown as (expression: import('typescript').Expression) => boolean,
      generatedRootExportName: undefined as ((expression: import('typescript').Expression) => string | undefined) | undefined,
    };
    const isGeneratedRegistryRoot = makeGeneratedRegistryRoot(proveCtx, GENERATOR_HEADER);
    const chainRootsAtHandwrittenRegistry = makeHandwrittenRegistryChecker(proveCtx);
    proveCtx.isGeneratedRegistryRoot = isGeneratedRegistryRoot;
    proveCtx.chainRootsAtHandwrittenRegistry = chainRootsAtHandwrittenRegistry;
    // The exported name (`ids`/`keys`) of the generated-registry root, resolved
    // by SYMBOL, so an aliased import (`import { keys as encode } …`) still
    // selects the codec branch - not the local alias spelling.
    proveCtx.generatedRootExportName = (expression) => {
      const node = unwrapped(ts, expression);
      const rootId = rootIdentifierOf(ts, node);
      if (!rootId) return undefined;
      const symbol = canonical(checker.getSymbolAtLocation(rootId));
      for (const decl of symbol?.declarations ?? []) {
        if (
          ts.isVariableDeclaration(decl) &&
          ts.isIdentifier(decl.name) &&
          decl.getSourceFile().text.startsWith(GENERATOR_HEADER)
        ) {
          return decl.name.text;
        }
      }
      return undefined;
    };
    const { proveId, provePlain } = makeStampProver(proveCtx);
    const carriesTestIdExpr = makeCarriesTestId(proveCtx);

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
     * True when the module a specifier resolves to can be dropped entirely when
     * its last import goes. The rule is narrow and whitelist-based: a generated
     * registry (ownership header), a package declaring `"sideEffects": false`,
     * or a local module whose every top-level statement is an import/export of
     * another removable module or a `const` of plain data / package-builder
     * calls - with at least one builder leaf as positive evidence the module is
     * a test module (a config object of plain data is application data). Any
     * other statement (an expression, control flow, a class, a static block)
     * keeps the module alive: the import then degrades to `import './x';` so
     * the module's evaluation still runs.
     */
    const removableCache = new Map<string, boolean>();
    const isRemovableModule = (specifier: string, containingFile: string, visiting = new Set<string>()): boolean => {
      if (SPECIAL_QUERY_RE.test(specifier)) return false; // ships verbatim; keep the import
      const resolved = ts.resolveModuleName(specifier, containingFile, compilerOptions, ts.sys).resolvedModule?.resolvedFileName;
      if (!resolved) return false;
      const file = pathKey(resolved);
      // A dependency (node_modules, or realpathed outside the Vite root through a
      // workspace link) is removable only when its own manifest says so.
      const relToRoot = relative(root, file);
      if (file.includes('node_modules') || relToRoot.startsWith('..') || isAbsolute(relToRoot)) {
        return packageDeclaresNoSideEffects(resolved);
      }
      const cached = removableCache.get(file);
      if (cached !== undefined) return cached;
      if (visiting.has(file)) return false;
      visiting.add(file);
      let result = false;
      try {
        const text = readFileSync(file, 'utf8');
        if (text.startsWith(GENERATOR_HEADER)) {
          result = true;
        } else {
          const source = sources.get(file) ?? program.getSourceFile(file) ?? ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, /x$/.test(file) ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
          let hasBuilderLeaf = false;
          let sawValueStatement = false;
          let inert = true;
          for (const statement of source.statements) {
            if (ts.isImportDeclaration(statement)) {
              if (statement.importClause?.isTypeOnly) continue;
              const spec = statement.moduleSpecifier;
              if (!ts.isStringLiteralLike(spec) || !isRemovableModule(spec.text, file, visiting)) {
                inert = false;
                break;
              }
              continue;
            }
            if (ts.isExportDeclaration(statement)) {
              if (statement.moduleSpecifier) {
                const spec = statement.moduleSpecifier;
                if (!ts.isStringLiteralLike(spec) || !isRemovableModule(spec.text, file, visiting)) {
                  inert = false;
                  break;
                }
              }
              continue;
            }
            if (ts.isVariableStatement(statement)) {
              sawValueStatement = true;
              for (const decl of statement.declarationList.declarations) {
                if (!decl.initializer) {
                  inert = false;
                  break;
                }
                const value = plainDataValue(proveCtx, decl.initializer, 0);
                if (!value.plain) {
                  inert = false;
                  break;
                }
                hasBuilderLeaf = hasBuilderLeaf || value.builderLeaf;
              }
              if (!inert) break;
              continue;
            }
            inert = false;
            break;
          }
          // Positive evidence protects application data: a module of plain
          // `const` data is not a test module. A pure import/export barrel has
          // no value statements and is removable when its targets are.
          result = inert && (hasBuilderLeaf || !sawValueStatement);
        }
      } catch {
        result = false;
      }
      visiting.delete(file);
      removableCache.set(file, result);
      return result;
    };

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

    /** Attribute names compare the way the DOM compares them (ASCII case-insensitive). */
    const isPolicedName = (name: string): boolean => name.toLowerCase() === attribute.toLowerCase();

    /**
     * The narrow JSX-spread rule. A spread the analysis can read statically is
     * checked key by key; anything opaque (`{...props}`, a helper result, an
     * import) is ALLOWED through - property forwarding is legitimate - and the
     * emitted artifacts are scanned for the attribute name instead
     * (`RETAINED_ATTRIBUTE`). No mutation tracking: only writes in the same
     * file, directly on the spread binding, are considered.
     */
    type SpreadProblem =
      | { kind: 'raw'; node: import('typescript').Node }
      | { kind: 'computed'; node: import('typescript').Node }
      | { kind: 'reassignable'; node: import('typescript').Node }
      | { kind: 'written'; node: import('typescript').Node }
      | { kind: 'opaque'; node: import('typescript').Node };

    /** Key-by-key check of an object literal a spread reads. */
    const checkObjectLiteral = (
      literal: import('typescript').ObjectLiteralExpression,
      file: string,
      source: import('typescript').SourceFile,
      dom: boolean,
    ): SpreadProblem | undefined => {
      for (const property of literal.properties) {
        if (ts.isSpreadAssignment(property)) {
          // A nested spread inherits the FULL rule - the same one as a direct
          // spread on the same element: an opaque hole
          // (`{...{ title: 'safe', ...attrs }}` with attrs built at runtime) can
          // carry the policed attribute under a computed key, and a nested
          // rest's later writes are checked too.
          const inner = checkSpread(property.expression, file, source, true, dom);
          if (inner) return inner;
          continue;
        }
        const name = (property as { name?: import('typescript').PropertyName }).name;
        if (!name) continue;
        const staticName = staticKeyName(ts, checker, (e) => unwrapped(ts, e), name);
        if (ts.isComputedPropertyName(name) && staticName === undefined) {
          return { kind: 'computed', node: name };
        }
        if (staticName !== undefined && isPolicedName(staticName)) {
          return { kind: 'raw', node: name };
        }
      }
      return undefined;
    };

    /**
     * The verified forwarding mechanism: a spread of
     * `omitTestIdAttribute(props)` (recognized by symbol, through imports,
     * aliases and re-exports). The helper removes the reserved attribute
     * case-insensitively at runtime in production - the HTML parser lowercases
     * attribute names, so binding out one exact-case key in a destructuring
     * (`{ 'data-testid': _t, ...rest }`) does NOT exclude `DATA-TESTID` from
     * `rest`, and no static scan sees a runtime-computed key.
     */
    const isForwardHelperCall = (node: import('typescript').Node): boolean =>
      ts.isCallExpression(node) &&
      !node.questionDotToken &&
      resolveHelper(node.expression) === 'omitTestIdAttribute' &&
      node.arguments.length === 1 &&
      !ts.isSpreadElement(node.arguments[0]);

    /**
     * A rest binding forwards safely only when its destructuring explicitly
     * binds the policed attribute out (`const { 'data-testid': _t, ...rest } =
     * props`), so the reserved key cannot ride along inside `rest`.
     */
    const restExcludesAttribute = (decl: import('typescript').BindingElement): boolean => {
      const pattern = decl.parent;
      if (!ts.isObjectBindingPattern(pattern)) return false;
      for (const el of pattern.elements) {
        if (el === decl || el.dotDotDotToken) continue;
        // `{'data-testid': _t, ...}` carries the key in propertyName; shorthand
        // `{ title }` carries it in name.
        const keyNode = (el.propertyName ?? el.name) as import('typescript').Node;
        const staticName = staticKeyName(ts, checker, (e) => unwrapped(ts, e), keyNode);
        if (staticName !== undefined && isPolicedName(staticName)) return true;
      }
      return false;
    };

    /**
     * Writes into a spread object after its declaration, through the binding or
     * ANY local alias of it. The shared analyzer owns the rule so the macro and
     * strict lanes refuse the same shapes: a statically named non-attribute key
     * cannot introduce the policed attribute, a runtime-computed key (or an
     * `Object.assign`/`defineProperties`) can.
     */
    const checkLocalWrites = (
      _id: import('typescript').Identifier,
      declaration: import('typescript').Node,
      source: import('typescript').SourceFile,
    ): SpreadProblem | undefined => {
      const mutation = findSpreadMutation(ts, checker, source, declaration, attribute);
      if (!mutation) return undefined;
      return mutation.kind === 'raw' ? { kind: 'raw', node: mutation.node } : { kind: 'written', node: mutation.node };
    };

    const checkSpread = (
      spread: import('typescript').Expression,
      file: string,
      source: import('typescript').SourceFile,
      nested = false,
      dom = false,
    ): SpreadProblem | undefined => {
      const node = unwrapped(ts, spread);
      // The verified forwarding helper is allowed everywhere, including nested.
      if (isForwardHelperCall(node)) return undefined;
      if (ts.isObjectLiteralExpression(node)) return checkObjectLiteral(node, file, source, dom);
      if (ts.isIdentifier(node)) {
        const symbol = canonical(checker.getSymbolAtLocation(node));
        for (const decl of symbol?.declarations ?? []) {
          if (ts.isBindingElement(decl) && decl.dotDotDotToken) {
            // The rest's own later writes are always checked - direct or nested.
            const writes = checkLocalWrites(node, decl, source);
            if (writes) return writes;
            // On a DOM element a rest binding is refused outright: binding one
            // exact-case key out (`{ 'data-testid': _t, ...rest }`) does not
            // exclude other case variants (`DATA-TESTID` renders as the policed
            // attribute after the HTML parser lowercases it), so use
            // {...omitTestIdAttribute(rest)} instead. Nested inside a literal on
            // a component, the rest must at least bind the policed key out.
            if (dom) return { kind: 'opaque', node };
            if (nested && !restExcludesAttribute(decl)) return { kind: 'opaque', node };
            return undefined;
          }
          if (!ts.isVariableDeclaration(decl) || !decl.initializer) continue;
          // A `let`/`var` spread object: its initialiser is not what the element renders.
          if ((decl.parent.flags & ts.NodeFlags.Const) === 0) {
            return { kind: 'reassignable', node };
          }
          const init = unwrapped(ts, decl.initializer);
          if (ts.isObjectLiteralExpression(init)) {
            const problem = checkObjectLiteral(init, file, source, dom) ?? checkLocalWrites(node, decl, source);
            if (problem) return problem;
            return undefined;
          }
          // Anything else (a call, an import, a parameter) is opaque: allowed at
          // the top level of a COMPONENT (forwarding through a component), refused
          // when nested inside a literal the build otherwise reads key by key, and
          // always refused on a DOM element.
          return nested || dom ? { kind: 'opaque', node } : undefined;
        }
        // An identifier that resolved to no literal/rest/const declaration at all
        // (a parameter, an import): opaque under the same rule.
        return nested || dom ? { kind: 'opaque', node } : undefined;
      }
      // Calls, member accesses, conditionals, JSX props: opaque forwarding.
      return nested || dom ? { kind: 'opaque', node } : undefined;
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
                  const verdict = proveId(expr.arguments[0]);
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
              // React's dangerouslySetInnerHTML ships the __html string as real
              // markup: a static HTML string carrying the policed attribute in it
              // reaches the production DOM, so it is refused with coordinates.
              if (attr.name.getText(source) === 'dangerouslySetInnerHTML' && init && ts.isJsxExpression(init) && init.expression) {
                const expr = unwrapped(ts, init.expression);
                if (ts.isObjectLiteralExpression(expr)) {
                  for (const prop of expr.properties) {
                    if (ts.isPropertyAssignment(prop) && prop.name.getText(source) === '__html') {
                      const html = unwrapped(ts, prop.initializer);
                      if (ts.isStringLiteralLike(html)) {
                        const found = findHtmlAttribute(html.text, attribute);
                        if (found) {
                          errors.push({
                            file,
                            pos: prop.getStart(source),
                            message: `RETAINED_ATTRIBUTE: dangerouslySetInnerHTML __html carries "${found.spelling}" as markup, and a strict build serves no test attributes; render the inner content as JSX (a stamp inside it is stripped) or remove the attribute from the string`,
                          });
                        }
                      }
                    }
                  }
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
            if (!isStamp) {
              const pushSpreadProblem = (problem: SpreadProblem): void => {
                if (problem.kind === 'raw') {
                  errors.push({
                    file,
                    pos: problem.node.getStart(source),
                    message: `RAW_ATTRIBUTE: ${attribute} inside a JSX spread is not allowed in a strict build; use {...testIdProps(id)}`,
                  });
                } else if (problem.kind === 'computed') {
                  errors.push({
                    file,
                    pos: problem.node.getStart(source),
                    message: `RAW_ATTRIBUTE: the key of "${problem.node.getText(source)}" is computed at runtime, so a strict build cannot exclude ${attribute} from this spread; pass a statically named object or {...testIdProps(id)}`,
                  });
                } else if (problem.kind === 'reassignable') {
                  errors.push({
                    file,
                    pos: problem.node.getStart(source),
                    message: `RAW_ATTRIBUTE: "${problem.node.getText(source)}" can be reassigned before the element renders, so a strict build cannot exclude ${attribute} from this spread; use a const object or {...testIdProps(id)}`,
                  });
                } else if (problem.kind === 'opaque') {
                  errors.push({
                    file,
                    pos: problem.node.getStart(source),
                    message: `UNSAFE_SPREAD: an opaque spread here can carry "${attribute}" under a runtime-computed key, and a strict build cannot exclude it (HTML lowercases attribute names, so binding out one case variant is not enough); enumerate the props explicitly ({...{ id: props.id }}), strip the reserved key with the verified helper ({...omitTestIdAttribute(rest)} - it removes the attribute case-insensitively in production), or forward through a component`,
                  });
                } else {
                  errors.push({
                    file,
                    pos: problem.node.getStart(source),
                    message: `RAW_ATTRIBUTE: "${problem.node.getText(source)}" writes into an object this spread reads after its declaration, so a strict build cannot exclude ${attribute} from it; build the object whole or use {...testIdProps(id)}`,
                  });
                }
              };
              // The DOM boundary is part of the spread rule itself (the `dom`
              // flag): an opaque or rest spread directly on a DOM element can
              // carry the policed attribute under a runtime-computed key, which
              // no artifact scan can see, so only a statically readable literal
              // (checked key by key, nested spreads included) or the verified
              // {...omitTestIdAttribute(props)} helper is allowed there. On
              // components opaque forwarding stays allowed - it lands on the
              // component's own DOM element, which this rule covers.
              const tag = node.tagName;
              const dom = ts.isIdentifier(tag) && /^[a-z]/.test(tag.text);
              const problem = checkSpread(spread, file, source, false, dom);
              if (problem) pushSpreadProblem(problem);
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
            const verdict = proveId(idArg);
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

    /**
     * True when the reference sits inside a hand-written registry proven to be
     * plain builder data (`const ids = { app: { root: atom } } as const`). A
     * read there is registry membership, not business use of the ID.
     */
    const enclosedByProvenRegistry = (node: import('typescript').Node): boolean => {
      for (
        let current: import('typescript').Node | undefined = node.parent;
        current && !ts.isStatement(current);
        current = current.parent
      ) {
        if (ts.isVariableDeclaration(current) && current.initializer) {
          const value = plainDataValue(proveCtx, current.initializer, 0);
          if (value.plain && value.builderLeaf) return true;
        }
      }
      return false;
    };

    /**
     * Validates the VALUES of a literal `defineTestId` / `defineTestIdScope`
     * declaration against the CLI / runtime semantics (assertNonEmptyString on
     * the path, value and factory prefix; `type` in its set; `keyCodec` a
     * non-empty tuple of 'string' | 'number'; scope name/parent/target
     * non-empty). Returns the problem, or undefined when the literals are valid.
     */
    const declarationValueProblem = (
      ts: Ts,
      init: import('typescript').CallExpression,
      helper: string,
    ): string | undefined => {
      const args = init.arguments;
      const nonEmpty = (s: string): boolean => s.trim() !== '';
      /**
       * Normalizes an options object literal into a name -> value map, the way
       * the CLI grammar sees it: computed keys with a static name
       * (`{ ['value']: '' }`) resolve to that name, and a spread of a const-bound
       * object literal (`const options = { value: '' } as const;
       * defineTestId('app.root', { ...options })`) merges its properties.
       * Returns undefined when a key or spread cannot be resolved statically
       * (the plain-data proof of the arguments already refuses those forms).
       */
      const normalizeOptions = (
        opts: import('typescript').ObjectLiteralExpression,
        depth: number,
      ): Map<string, import('typescript').Node> | undefined => {
        if (depth > 8) return undefined;
        const out = new Map<string, import('typescript').Node>();
        const addFrom = (obj: import('typescript').ObjectLiteralExpression, d: number): boolean => {
          if (d > 8) return false;
          for (const prop of obj.properties) {
            if (ts.isSpreadAssignment(prop)) {
              const e = unwrapped(ts, prop.expression);
              if (ts.isObjectLiteralExpression(e)) {
                if (!addFrom(e, d + 1)) return false;
                continue;
              }
              if (ts.isIdentifier(e)) {
                const symbol = canonical(checker.getSymbolAtLocation(e));
                let merged = false;
                for (const decl of symbol?.declarations ?? []) {
                  if (ts.isVariableDeclaration(decl) && decl.initializer && (decl.parent.flags & ts.NodeFlags.Const) !== 0) {
                    const initObj = unwrapped(ts, decl.initializer);
                    if (ts.isObjectLiteralExpression(initObj)) {
                      if (!addFrom(initObj, d + 1)) return false;
                      merged = true;
                    }
                  }
                }
                if (!merged) return false;
                continue;
              }
              return false;
            }
            if (ts.isPropertyAssignment(prop)) {
              // staticKeyName resolves computed keys with a static name too.
              const name = staticKeyName(ts, checker, (x) => unwrapped(ts, x), prop.name);
              if (name === undefined) return false;
              out.set(name, prop.initializer);
              continue;
            }
            if (ts.isShorthandPropertyAssignment(prop)) {
              out.set(prop.name.text, prop.name);
              continue;
            }
            return false;
          }
          return true;
        };
        return addFrom(opts, 0) ? out : undefined;
      };
      if (helper === 'defineTestId') {
        const pathNode = args.length >= 1 ? unwrapped(ts, args[0]) : undefined;
        if (pathNode && ts.isStringLiteralLike(pathNode) && !nonEmpty(pathNode.text)) {
          return `the path is empty (sid() needs at least one part)`;
        }
        const opts = args.length >= 2 ? unwrapped(ts, args[1]) : undefined;
        if (!opts || !ts.isObjectLiteralExpression(opts)) return undefined;
        const map = normalizeOptions(opts, 0);
        if (!map) return undefined;
        // Read `type` FIRST, whatever order the options were written in.
        let type = 'static';
        const typeNode = map.get('type');
        if (typeNode) {
          const tv = unwrapped(ts, typeNode as import('typescript').Expression);
          if (ts.isStringLiteralLike(tv)) {
            if (!['static', 'factory', 'bare'].includes(tv.text)) {
              return `option "type" must be 'static', 'factory' or 'bare', got "${tv.text}"`;
            }
            type = tv.text;
          }
        }
        for (const [keyText, valueNode] of map) {
          const val = unwrapped(ts, valueNode as import('typescript').Expression);
          if ((keyText === 'value' || keyText === 'prefix') && ts.isStringLiteralLike(val)) {
            if (!nonEmpty(val.text)) return `option "${keyText}" must be a non-empty string`;
            if (keyText === 'prefix' && val.text.endsWith('-')) return `a factory prefix cannot end in a hyphen ("${val.text}")`;
          }
          if (keyText === 'keyCodec' && ts.isArrayLiteralExpression(val)) {
            const parts = val.elements.map((el) => {
              const e = unwrapped(ts, el);
              return ts.isStringLiteralLike(e) ? e.text : undefined;
            });
            if (type !== 'factory' || !val.elements.length || parts.some((p) => p !== 'string' && p !== 'number')) {
              return `option "keyCodec" requires a factory and a non-empty tuple of 'string' | 'number'`;
            }
          }
        }
        return undefined;
      }
      // defineTestIdScope: { name, parent, target, ... } — non-empty strings.
      const opts = args.length >= 1 ? unwrapped(ts, args[0]) : undefined;
      if (!opts || !ts.isObjectLiteralExpression(opts)) return undefined;
      const map = normalizeOptions(opts, 0);
      if (!map) return undefined;
      for (const [keyText, valueNode] of map) {
        if (!['name', 'parent', 'target'].includes(keyText)) continue;
        const val = unwrapped(ts, valueNode as import('typescript').Expression);
        if (ts.isStringLiteralLike(val) && !nonEmpty(val.text)) {
          return `option "${keyText}" must be a non-empty string`;
        }
      }
      return undefined;
    };

    // Pass A2: verified forwarding calls — in a strict (stripping) build the
    // runtime flag is not folded the same way by every bundler (rolldown-vite
    // leaves a `typeof process` guard that evaluates to "enabled" in the
    // browser), so the adapter pins the strip explicitly:
    // `omitTestIdAttribute(rest)` -> `omitTestIdAttribute(rest, <attr>, true)`.
    // The attribute is injected as a fold-proof char reduction so no minifier
    // re-creates the literal in the chunk (the artifact scan refuses it).
    const attrExpr =
      attribute === 'data-testid'
        ? 'void 0'
        : `[${[...attribute].map((c) => JSON.stringify(c)).join(',')}].reduce((a, c) => a + c, '')`;
    for (const [file, source] of sources) {
      const visitHelperCalls = (node: import('typescript').Node): void => {
        if (
          ts.isCallExpression(node) &&
          !node.questionDotToken &&
          resolveHelper(node.expression) === 'omitTestIdAttribute' &&
          node.arguments.length >= 1 &&
          node.arguments.length <= 2 &&
          !node.arguments.some((a) => ts.isSpreadElement(a))
        ) {
          // INSERT after the last argument instead of replacing the whole call:
          // a nested call shares its range with the outer one, and a textual
          // replacement of the outer range swallowed the inner edit (the built
          // file carried `…true)void 0, true))`, a syntax error).
          const last = node.arguments[node.arguments.length - 1];
          const suffix = node.arguments.length === 1 ? `${attrExpr}, true` : 'true';
          edits(file).push({ start: last.getEnd(), end: last.getEnd(), replacement: `, ${suffix}` });
        }
        ts.forEachChild(node, visitHelperCalls);
      };
      visitHelperCalls(source);
    }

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
              // The declaration is removed with the stamp, so its own arguments
              // must be literal data: `defineTestId('app.root', { note: note() })`
              // runs note() at module evaluation, which would happen only in the
              // E2E lane once production removes the declaration.
              let argsOk =
                init.arguments.length >= 1 && ts.isStringLiteralLike(unwrapped(ts, init.arguments[0]));
              for (const arg of init.arguments) {
                const verdict = provePlain(arg as import('typescript').Expression, 0);
                if (!verdict.ok) {
                  argsOk = false;
                  errors.push({
                    file,
                    pos: verdict.node.getStart(source),
                    message: `SIDE_EFFECT: the ${helper} declaration's argument runs code at module evaluation, and the strict build removes the declaration with the stamp, so the effect would run only in the E2E lane; make the options literal data`,
                  });
                  break;
                }
              }
              // Literal is not enough: the VALUE must also be valid by the CLI /
              // runtime semantics. `defineTestId('app.root', { value: '' })`
              // type-checks, but the declaration throws at module evaluation
              // (sid() needs at least one part) - in the E2E lane only, once
              // production removes it.
              const valueProblem = declarationValueProblem(ts, init, helper);
              if (valueProblem) {
                argsOk = false;
                errors.push({
                  file,
                  pos: init.getStart(source),
                  message: `SIDE_EFFECT: the ${helper} declaration is invalid at module evaluation (${valueProblem}), and the strict build removes the declaration with the stamp, so the throw would happen only in the E2E lane; fix the literal value`,
                });
              }
              const symbol = canonical(checker.getSymbolAtLocation(node.name));
              if (symbol) {
                let safe = argsOk;
                for (const ref of findReferences(symbol, true)) {
                  const kind = classifyReference(ref, node.name);
                  if (kind !== 'runtime') continue;
                  // A factory call hoisted into a const that only stamps read is
                  // not business code: the const goes with the stamps. A read
                  // inside a proven hand-written registry is membership, not use.
                  if (enclosedByStampOnlyDeclarator(ref.node) || enclosedByProvenRegistry(ref.node)) continue;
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
                    // on what else leaves: decisions are collected per statement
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

    // Pass B2: a local const that only deleted stamps read is stamp-only itself,
    // when its value IS a test ID and its initializer is deletable.
    // `const key = keys.items.row('BTC', 42)` otherwise keeps the generated
    // registry in the module graph even though nothing surviving reads the value.
    //
    // A const whose initializer CANNOT be deleted (`const key = row.id`,
    // `const v = compute()`) is KEPT on purpose: its computation - a getter
    // read, a call, an exception - must run in BOTH modes, in the same branch
    // and order, so it stays in the code while only the stamp is removed. It is
    // only refused when it carries a test ID (so the registry must leave the
    // graph) but cannot be deleted: then the effect would vanish with the
    // stamp or the registry would stay in the bundle, and the fix is to split
    // the computation from the ID.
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
          const verdict = proveId(initializer);
          // A proven hand-written registry literal (`const ids = { app: { root: atom } } as const`)
          // is pure builder data: it carries test IDs and is deletable.
          const registryLiteral = (() => {
            const value = plainDataValue(proveCtx, initializer, 0);
            return value.plain && value.builderLeaf;
          })();
          const deletable = verdict.ok || registryLiteral;
          // A binding carries a test ID when its value comes from the generated
          // registry, a hand-written registry, a package builder call or a
          // defineTestId-declared factory - through a member read, a call or a
          // registry literal.
          const carriesTestId = carriesTestIdExpr(initializer) || registryLiteral;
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
          // A read inside a proven hand-written registry is membership, not a
          // surviving use: the registry goes with the stamps.
          const blocking = refs.filter(
            (ref) => classifyReference(ref, node.name) === 'runtime' && !enclosedByProvenRegistry(ref.node),
          );
          if (blocking.length) {
            // Only a binding that *carries* a test ID turns a surviving read into
            // business code: plain data (`const label = 'Before'`) that happens to
            // feed a stamp is the app's own value.
            // A plain registry literal turns no read into business code (its own
            // module-internal reads, e.g. assertNoPrefixCollisions(ids), are not
            // uses of an ID); only a call/member/defineTestId value does.
            if (carriesTestIdExpr(initializer)) {
              for (const ref of blocking) {
                // A read inside a proven hand-written registry is membership,
                // not business use of the ID.
                if (enclosedByProvenRegistry(ref.node)) continue;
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
          if (!deletable) {
            if (carriesTestId) {
              // One actionable failure per file: when a stamp in this file already
              // failed, the declaration it reads is not a second problem, and the
              // extra diagnostic buries the coordinates of the real one.
              const alreadyReported = errors.some((error) => error.file === file);
              if (!alreadyReported) {
                errors.push({
                  file,
                  pos: verdict.node.getStart(source),
                  message: `SIDE_EFFECT: "${node.name.getText(source)}" is initialised by an expression the strict build cannot delete, and the deleted stamps were its only readers; split the computation from the ID - compute the key into a const first (const key = …), then read the ID (const id = ids.app.retry(key)) - so the computation survives the removed stamp and the registry can leave the graph`,
                });
              }
            }
            // Otherwise the const stays: its evaluation runs in both modes.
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
              // no side effects; otherwise its evaluation is kept in place as a
              // side-effect import.
              if (moduleName && !isRemovableModule(moduleName, file)) {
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
            if (moduleName && !isRemovableModule(moduleName, file)) {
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
              : "a raw attribute arrived through a spread the analysis could not read. Use {...testIdProps(id)}, or set `verify: 'off'` when your own code legitimately names the attribute"),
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
        const needles = [`'${token}'`, `\"${token}\"`, '`' + token + '`'];
        if (meta.kind === 'prefix') needles.push(`'${token}-`, `\"${token}-`, '`' + token + '-');
        if (needles.some((needle) => text.includes(needle))) {
          hits.push(`  RETAINED_TEST_ID: "${token}" (declared at ${meta.at}) survives in ${fileName}`);
        }
      }
    }
    return hits;
  };


  /**
   * Analyzes the whole project in macro mode: one program per referenced
   * subproject (the CLI's model), the stamps of every TSX file, and the
   * cross-file uniqueness verdict. The transform then reads the checker of the
   * program that actually owns the file, so generator and transformer judge the
   * same project with the same options.
   */
  const analyzeMacroProject = (): Diagnostic[] => {
    macroFiles = new Map();
    macroProjectStamps = [];
    if (!tsModule) return [];
    let project;
    try {
      project = resolveProject(tsModule, root, undefined, undefined);
    } catch {
      return [];
    }
    const diagnostics: Diagnostic[] = [];
    const records: StampRecord[] = [];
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
      for (const file of sub.files) {
        const sourceFile = program.getSourceFile(file) ?? program.getSourceFile(file.replace(/\//g, '\\'));
        if (!sourceFile) continue;
        const key = pathKey(file);
        // The FIRST subproject that can read the file owns it; a file included
        // in two projects is still one declaration site (see dedupeStamps).
        // Plain modules are kept too: the forwarding helper there is recognized
        // by SYMBOL, exactly like in TSX, so a local parameter that spells an
        // import alias is never rewritten.
        if (!macroFiles.has(key)) macroFiles.set(key, { program, checker, sourceFile });
        if (!/\.[jt]sx$/.test(file)) continue;
        const result = analyzeStamps(tsModule, sourceFile, checker, file, attribute);
        diagnostics.push(...result.diagnostics);
        records.push(...result.stamps);
      }
    }
    macroProjectStamps = dedupeStamps(records);
    if (legacy.length) {
      diagnostics.push({
        code: 'LEGACY_DECLARATION',
        location: legacy[0],
        message:
          'macro mode treats the testIdProps JSX stamp as the single source of test ID declaration, but defineTestId/defineTestIdScope declarations were also found in the scanned sources; migrate them to JSX stamps first (generate-registry migrate converts a legacy handwritten registry)',
      });
    }
    return diagnostics;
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
   */
  const ownModuleName = (id: string): string | undefined => {
    const file = graphFile(id);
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
  const macroTransform = (ctx: HookContext, code: string, id: string): TransformResult | null => {
    if (!tsModule) return null;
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
      if (known && known.sourceFile.text !== code) {
        analyzeMacroProject();
        known = macroFiles.get(file);
      }
      const checked = known && known.sourceFile.text === code ? { sourceFile: known.sourceFile, checker: known.checker } : undefined;
      const forced = forceHelperModule(tsModule, code, attribute, strip, checked);
      return forced === null ? null : { code: forced, map: null };
    }
    let entry = macroFiles.get(file);
    if (entry && entry.sourceFile.text !== code) {
      // Dev: the module changed after `buildStart`, so the project analysis (and
      // with it every checker) has to reflect the current text.
      analyzeMacroProject();
      entry = macroFiles.get(file);
    } else if (!entry) {
      // A module created after `buildStart` is not in the program yet: the
      // project has to be re-read before it can be called out-of-project. One
      // attempt per (file, text shape), so a genuinely foreign module does not
      // rebuild the project on every request.
      const attempt = `${file}|${code.length}`;
      if (!macroUnknownModules.has(attempt)) {
        macroUnknownModules.add(attempt);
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
    const result = transformMacroModule(tsModule, code, file, attribute, strip, sourceFile, checker, current !== undefined);
    macroAnalyzed.add(file);
    if (result.errors.length) {
      ctx.error('[playwright-elements/testids] macro build failed:\n' + formatMacroDiagnostics(result.errors));
    }
    // Cross-file uniqueness has to be judged against the CURRENT text: in dev a
    // duplicate added after `buildStart` must fail on the next request, and
    // removing it must clear the failure without a restart.
    const own = `${file}:`;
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
    const others = [...macroProjectStamps, ...macroBundledStamps.values()].filter((stamp) => !stamp.location.startsWith(own));
    const duplicates = validateStamps(dedupeStamps([...others, ...result.stamps]));
    if (duplicates.length) {
      ctx.error(
        '[playwright-elements/testids] macro build failed:\n' +
          formatMacroDiagnostics(duplicates) +
          '\n  One semantic path has exactly one declaration site in the whole project; this verdict reflects the module as it is now.',
      );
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
    rebuildMacroTokens();
    if (result.code === null) return null;
    return { code: result.code, map: null };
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
      if (!strip || !verifyArtifacts) continue;
      const texts = [typeof chunk.code === 'string' ? chunk.code : undefined, typeof chunk.source === 'string' ? chunk.source : undefined];
      const name = typeof chunk.fileName === 'string' ? chunk.fileName : '(asset)';
      for (const text of texts) {
        if (!text) continue;
        for (const token of macroTokens) {
          if (text.includes(token)) hits.push(`  RETAINED_TEST_ID: "${token}" survives in ${name}`);
        }
        if (macroCallSurvives(text)) {
          hits.push(`  UNSTRIPPED_MACRO: a testIdProps(...) call survives in ${name}; the module was not transformed (unanalyzed import or query copy)`);
        }
      }
    }
    // The attribute name itself is prohibited: a `data-testid` literal that no
    // stamp wrote (a public/ page, an object spread under a computed key, an
    // HTML string) ships to production and no stamp scan can see it.
    if (strip && verifyArtifacts) hits.push(...retainedAttribute(bundle));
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
    apply(_config, env) {
      if (macro) {
        // Macro mode serves in dev AND build: dev/E2E inject the attribute,
        // production strips it (PE_TESTIDS overrides, see macroStrip).
        macroCommand = env.command;
        return true;
      }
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
      if (macro) {
        if (!macroStrip() || !verifyArtifacts) return html;
        const macroFound = findHtmlAttribute(html, attribute);
        if (!macroFound) return html;
        const before = html.slice(0, macroFound.index);
        const line = before.split('\n').length;
        const column = before.lastIndexOf('\n') === -1 ? macroFound.index + 1 : macroFound.index - before.lastIndexOf('\n');
        throw new Error(
          `[playwright-elements/testids] macro production build failed:\n  index.html:${line}:${column} RAW_ATTRIBUTE: "${macroFound.spelling}" is written in the HTML entry; in macro mode set test IDs from the testIdProps JSX stamp, which the build strips, or remove the attribute`,
        );
      }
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
      if (macro) {
        macroUnknownModules.clear();
        macroAnalyzed.clear();
        macroTokensByFile.clear();
        macroTokens = new Set();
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
              '\n  The macro analyzer judges the whole project (every referenced tsconfig), exactly like `generate-registry --macro`.',
          );
        }
        if (macroStrip() && verifyArtifacts) scanPublicDir('macro');
        return;
      }
      await analyzeAll(root);
      if (strict && verifyArtifacts) scanPublicDir();
    },
    /**
     * The plan must reflect the file as it is now. In dev a module changes
     * between requests while `buildStart` already ran, and returning the startup
     * plan handed Vite the old text; the on-disk content decides instead.
     */
    async transform(code, id) {
      if (macro) return macroTransform(this, code, id);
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
     * walk cannot see (a query import, an injected import) would otherwise ship
     * untransformed, so the strict build fails instead. A verbatim query id
     * (`?raw`, `?url`, `?inline`, `?worker`) is reported even when the plain file
     * was analysed: the raw copy ships unstripped.
     */
    async buildEnd() {
      if (macro) {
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
        if (macroStrip() && verifyArtifacts && typeof this.getModuleIds === 'function') {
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
        return;
      }
      if (!strict || typeof this.getModuleIds !== 'function') return;
      const orphans = new Set<string>();
      for (const id of this.getModuleIds()) {
        if (SPECIAL_QUERY_RE.test(id)) {
          const file = pathKey(id.split('?')[0]);
          if (!SOURCE_RE.test(file) || /\.d\.[cm]?ts$/.test(file)) continue;
          // A `?raw` copy of a module OUTSIDE the root still ships its source,
          // so the root is not the boundary of the verbatim check - and neither
          // is an installed package: the query copies its text verbatim even
          // though the dependency is bundled by design.
          if (!existsSync(file)) continue;
          // A verbatim query copy (`?raw`, `?url`, `?inline`, `?worker`) ships
          // unstripped, so it is refused only when the file itself carries
          // test-ID markers; a plain data module imported with ?raw is safe and
          // keeps its Vite semantics.
          let text = '';
          try {
            text = readFileSync(file, 'utf8');
          } catch {
            text = '';
          }
          if (tsModule && hasTestIdMarkers(tsModule, file, text, attribute)) {
            orphans.add(`${sourceLabel(file)} (imported with ${id.slice(id.indexOf('?'))})`);
          }
          continue;
        }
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
        if (macro) {
          macroBundlePass(this, bundle);
          return;
        }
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
              "A test ID reached the artifact although the analysis planned to remove it. Reach the module " +
              "through a static import (the walk cannot prove a computed one), or set `verify: 'off'` when " +
              'your own data legitimately contains the same literal.',
          );
        }
      },
    },
    writeBundle(this: HookContext, options, bundle) {
      if (macro) {
        if (macroStrip() && verifyArtifacts) {
          const dir = options.dir ?? join(root, 'dist');
          const hits: string[] = [];
          for (const item of Object.values(bundle)) {
            const chunk = item as { fileName?: string };
            if (!chunk.fileName || /\.map$/i.test(chunk.fileName)) continue;
            const written = join(dir, chunk.fileName);
            if (!existsSync(written)) continue;
            const text = readFileSync(written, 'utf8');
            for (const token of macroTokens) {
              if (text.includes(token)) hits.push(`  RETAINED_TEST_ID: "${token}" reaches the emitted ${chunk.fileName}`);
            }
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
        return;
      }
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
      if (macro) {
        for (const bundle of lastBundles) macroBundlePass(this, bundle);
        return;
      }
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
          if (typeof chunk.fileName === 'string' && /\.map$/i.test(chunk.fileName)) {
            // The serialized map can arrive as a string OR as bytes (a late
            // generateBundle hook writing `new TextEncoder().encode(...)`);
            // both are cleaned, and on rollup/Vite 5.4.21 the returned output
            // shares this object, so the returned .map is clean too.
            if (typeof chunk.source === 'string') {
              try {
                const map = JSON.parse(chunk.source) as MapLike;
                if (applyMapSanitizing(map)) chunk.source = JSON.stringify(map);
              } catch {
                // not a JSON map — leave it
              }
            } else if (chunk.source instanceof Uint8Array) {
              try {
                const map = JSON.parse(new TextDecoder().decode(chunk.source)) as MapLike;
                if (applyMapSanitizing(map)) chunk.source = new TextEncoder().encode(JSON.stringify(map));
              } catch {
                // not a JSON map — leave it
              }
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
            "Do not rewrite bundle assets in a post generateBundle; emit them earlier or set `verify: 'off'` with a justification.",
        );
      }
    },
  };
};
