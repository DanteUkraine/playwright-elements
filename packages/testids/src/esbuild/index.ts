/**
 * The esbuild adapter (node-only).
 *
 * Vite and esbuild are the two build tools the README names, and both are
 * *build tools*, not frameworks: this file contains no JSX runtime, no
 * component model and no framework import. The macro analysis and the rewrite
 * live in `../vite/macro` and `../cli/*`, which know nothing about either
 * bundler; this adapter only translates esbuild's hook protocol into calls on
 * that shared transform, exactly as `../vite/index.ts` does for Rollup.
 *
 * The protocol is typed structurally on purpose: importing `esbuild` would make
 * it a peer dependency of the package, and the package declares none beyond
 * TypeScript. A plugin object is `{ name, setup }`; that is the whole contract.
 *
 * What it guarantees, in the same words as the README:
 *
 * - the whole project is analyzed at `onStart` (path grammar, duplicate sites,
 *   legacy declarations, hand-written DOM writes) and the build fails with
 *   `file:line:col` before a module is transformed;
 * - each module is rewritten with the shared transform: the stamp spread is
 *   removed in a stripping build and rewritten to `stampProps(...)` when
 *   `PE_TESTIDS=on`;
 * - `omitTestIdAttribute(props)` is pinned to the lane's decision, because its
 *   runtime default cannot read `process.env` in a browser bundle;
 * - a module that imports the generated registry into the browser graph is
 *   refused: the registry is a test artifact, not app code.
 *
 * What it does not do: the artifact scan (`RETAINED_ATTRIBUTE` and friends) is
 * the Vite adapter's, because it inspects Rollup's emitted chunks and HTML. An
 * esbuild user who needs the same verdict runs `generate-registry check` plus a
 * grep over the output, or uses the Vite adapter.
 */

import { readFileSync } from 'node:fs';
import { resolve as resolvePath, dirname } from 'node:path';
import { analyzeDomWrites } from '../cli/dom-writes';
import { parseForwardEntries, resolveForwardEntries, unresolvedForwardDiagnostics, type ForwardMatcher, type ForwardResolution } from '../cli/forward';
import { resolveProject } from '../cli/scan';
import { analyzeStamps, dedupeStamps, validateStamps, type StampRecord } from '../cli/stamps';
import { GENERATOR_HEADER } from '../cli/header';
import { analyzeStampCalls } from '../cli/stamp-calls';
import { loadTypescript, type Ts } from '../cli/tsload';
import type { Diagnostic } from '../cli/diagnostics';
import { flagVariant, isOwnStrippable, pathKey } from '../vite/paths';
import {
  forceHelperModule,
  isMacroModuleId,
  isMacroScriptId,
  MACRO_DEFAULT_ATTRIBUTE,
  parseJsxModule,
  parseModule,
  transformMacroModule,
} from '../vite/macro';

/** The plugin object an esbuild `plugins` array accepts. */
export interface EsbuildPlugin {
  readonly name: string;
  setup(build: EsbuildBuild): void;
}

/** The slice of esbuild's `PluginBuild` this adapter uses. */
export interface EsbuildBuild {
  readonly initialOptions: {
    readonly absWorkingDir?: string;
    readonly tsconfig?: string;
  };
  onStart(callback: () => Promise<void> | void): void;
  onResolve(
    options: { readonly filter: RegExp },
    callback: (args: { readonly path: string; readonly importer: string }) => EsbuildResolveResult | null,
  ): void;
  onLoad(
    options: { readonly filter: RegExp },
    callback: (args: { readonly path: string }) => Promise<EsbuildLoadResult | null> | EsbuildLoadResult | null,
  ): void;
}

export interface EsbuildResolveResult {
  readonly path: string;
}

export interface EsbuildLoadResult {
  readonly contents: string;
  readonly loader: 'ts' | 'tsx' | 'js' | 'jsx';
}

export interface EsbuildPluginOptions {
  /** Path of the generated module, so an app import of it can be refused. */
  readonly registry?: string;
  /**
   * The lane, when the build knows it better than the environment does.
   *
   * This lane has no dev mode to detect: esbuild hands a plugin no `command`,
   * so `esbuild --serve` is the same build as `esbuild`, and a serve bundle
   * would strip its test IDs and fail later at a locator. Pass `lane: 'keep'`
   * for a serve/dev build; the default stays "a build strips".
   *
   * Precedence: `lane` wins over `PE_TESTIDS`, which overrides the build
   * default in both directions (the same order the Vite adapter uses).
   */
  readonly lane?: 'strip' | 'keep';
  /**
   * Components that pass a stamp on to the one DOM element they render, as
   * `<module>#<export>`. Give `generate-registry` the same entries
   * (`--forward`), or the registry refuses the stamps this build accepts.
   */
  readonly forward?: readonly string[];
}

/** The stamp lane: the explicit option, then `PE_TESTIDS`, then "a build strips". */
const stripLane = (options: EsbuildPluginOptions): boolean => {
  if (options.lane !== undefined) return options.lane === 'strip';
  const flag = process.env.PE_TESTIDS;
  if (flag === 'off') return true;
  if (flag === 'on') return false;
  return true;
};

/**
 * The lane flag as a module. `strippable` imports `./flag`, and this decides
 * which copy the bundle receives: a browser has no `process`, no `define`
 * survives the guard in `./flag`, and an esbuild plugin cannot add a `define`
 * at all. The variant is taken from the importer's own directory, so every
 * copy of the package (pnpm, a nested duplicate) gets the flag that belongs to
 * it.
 */

const format = (diagnostics: readonly Diagnostic[]): string =>
  diagnostics
    // `related` is the other declaration site of a duplicate, or the second
    // half of a conflict: without it the reader sees one of the two coordinates
    // the diagnostic exists to give them.
    .map((d) => `  ${d.location ?? 'build'} [${d.code}] ${d.message}${d.related ? ` (see ${d.related})` : ''}`)
    .join('\n');

export function testIdsPlugin(options: EsbuildPluginOptions = {}): EsbuildPlugin {
  const forwardEntries = parseForwardEntries(options.forward ?? []);
  if (forwardEntries.errors.length) throw new Error(`[playwright-elements/testids] ${forwardEntries.errors.join('; ')}`);
  /** Per-file program data: the checker is what makes a keyed stamp provable. */
  const program = new Map<
    string,
    { sourceFile: import('typescript').SourceFile; checker: import('typescript').TypeChecker; forward: ForwardMatcher }
  >();
  let ts: Ts | undefined;
  let root = process.cwd();
  let registry = '';
  let projectStamps: StampRecord[] = [];

  const analyzeProject = (): Diagnostic[] => {
    const diagnostics: Diagnostic[] = [];
    if (!ts) return diagnostics;
    const spec = resolveProject(ts, root, undefined, registry || undefined);
    const stamps: StampRecord[] = [];
    const forwardResolutions: ForwardResolution[] = [];
    for (const sub of spec.projects) {
      if (!sub.files.length) continue;
      const created = ts.createProgram({ rootNames: [...sub.files], options: sub.options as never });
      const checker = created.getTypeChecker();
      const forwarding = resolveForwardEntries(ts, created, root, forwardEntries.entries);
      forwardResolutions.push(forwarding);
      for (const file of sub.files) {
        const sourceFile = created.getSourceFile(file);
        if (!sourceFile) continue;
        program.set(pathKey(file), { sourceFile, checker, forward: forwarding.matches });
        diagnostics.push(...analyzeDomWrites(ts, sourceFile, file, MACRO_DEFAULT_ATTRIBUTE));
        if (isMacroModuleId(file)) {
          const result = analyzeStamps(ts, sourceFile, checker, file, MACRO_DEFAULT_ATTRIBUTE, forwarding.matches);
          diagnostics.push(...result.diagnostics);
          stamps.push(...result.stamps);
        }
        // The generated registry mirrors these declarations; it is not one of them.
        if (sourceFile.text.startsWith(GENERATOR_HEADER)) continue;
        // A `stampId` call in a plain module declares a path exactly like a JSX
        // stamp does; the registry is built from both. The CLI always ran this
        // pass, the adapter did not, so a duplicate across the two forms built.
        const calls = analyzeStampCalls(ts, sourceFile, checker, file);
        diagnostics.push(...calls.diagnostics);
        stamps.push(...calls.stamps);
      }
    }
    projectStamps = dedupeStamps(stamps);
    diagnostics.push(...validateStamps(projectStamps));
    diagnostics.push(...unresolvedForwardDiagnostics(forwardEntries.entries, forwardResolutions, root));
    return diagnostics;
  };

  /** True when the module imports the generated registry into the browser graph. */
  const importsRegistry = (sourceFile: import('typescript').SourceFile, file: string): Diagnostic | undefined => {
    if (!ts) return undefined;
    for (const statement of sourceFile.statements) {
      if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
      const specifier = statement.moduleSpecifier.text;
      if (!specifier.startsWith('.')) continue;
      const target = pathKey(resolvePath(dirname(file), specifier));
      const expected = pathKey(resolvePath(root, options.registry ?? 'src/testIds/registry.generated.ts'));
      // The specifier may or may not carry the extension (esbuild resolves both).
      if (target !== expected && `${target}.ts` !== expected && `${target}.tsx` !== expected) continue;
      const pos = sourceFile.getLineAndCharacterOfPosition(statement.getStart(sourceFile));
      return {
        code: 'MACRO_REGISTRY_IMPORT',
        location: `${file}:${pos.line + 1}:${pos.character + 1}`,
        message: 'the generated registry is a test artifact: app code must not import it, or the module that reads test IDs ships to production. Import it from your tests instead',
      };
    }
    return undefined;
  };

  return {
    name: 'playwright-elements-testids',
    setup(build) {
      // Read once per build: the environment cannot change mid-build, and both
      // hooks must answer with the same lane.
      const strip = stripLane(options);
      build.onStart(async () => {
        root = pathKey(build.initialOptions.absWorkingDir ?? process.cwd());
        registry = pathKey(resolvePath(root, options.registry ?? 'src/testIds/registry.generated.ts'));
        ts = await loadTypescript();
        program.clear();
        projectStamps = [];
        const diagnostics = analyzeProject();
        if (diagnostics.length) {
          throw new Error(`[playwright-elements/testids] macro build failed:\n${format(diagnostics)}`);
        }
      });
      // Go regexps have no non-capturing groups, so this filter is what
      // esbuild can compile. The importer check keeps a consumer module that
      // happens to spell `./flag` untouched.
      build.onResolve({ filter: /^\.\/flag(\.js)?$/ }, (args) => {
        const from = pathKey(args.importer.split('?')[0]);
        if (!isOwnStrippable(from)) return null;
        return { path: flagVariant(from, strip) };
      });
      build.onLoad({ filter: /\.[cm]?[jt]sx?$/ }, async (args) => {
        if (!ts) return null;
        const file = pathKey(args.path);
        if (file.includes('node_modules') || /\.d\.[cm]?ts$/.test(file)) return null;
        const code = readFileSync(file, 'utf8');
        const known = program.get(file);
        const current = known && known.sourceFile.text === code ? known : undefined;
        if (isMacroModuleId(file)) {
          const sourceFile = current ? current.sourceFile : parseJsxModule(ts, file, code);
          const registryImport = importsRegistry(sourceFile, file);
          if (registryImport) throw new Error(`[playwright-elements/testids] macro build failed:\n${format([registryImport])}`);
          const result = transformMacroModule(
            ts,
            code,
            file,
            MACRO_DEFAULT_ATTRIBUTE,
            strip,
            sourceFile,
            current?.checker,
            current !== undefined,
            current?.forward,
          );
          if (result.errors.length) {
            throw new Error(`[playwright-elements/testids] macro build failed:\n${format(result.errors)}`);
          }
          if (result.code === null) return null;
          return { contents: result.code, loader: /\.jsx$/.test(file) ? 'jsx' : 'tsx' };
        }
        if (!isMacroScriptId(file)) return null;
        const scriptImport = importsRegistry(current ? current.sourceFile : parseModule(ts, file, code), file);
        if (scriptImport) throw new Error(`[playwright-elements/testids] macro build failed:\n${format([scriptImport])}`);
        const rewritten = forceHelperModule(ts, code, MACRO_DEFAULT_ATTRIBUTE, strip, current);
        if (rewritten === null) return null;
        return { contents: rewritten, loader: /\.js$/.test(file) ? 'js' : 'ts' };
      });
    },
  };
}
