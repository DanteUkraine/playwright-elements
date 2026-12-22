/**
 * The esbuild adapter (node-only).
 *
 * esbuild is a build tool, not a framework, and this file treats it as one: it
 * contains no JSX runtime, no component model and no framework import. The
 * macro analysis and the rewrite live in `../vite/macro` and `../cli/*`, which
 * know nothing about any bundler; this adapter only translates esbuild's hook
 * protocol into calls on that shared transform, exactly as `../vite/index.ts`
 * does for Rollup and `../next/index.ts` for Turbopack and webpack.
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
 * - a module that imports the generated registry by a relative path, as 2.0.1
 *   matched it, is refused in a build that bundles the registry: at the path
 *   esbuild followed when it resolves such a path from that module, else when
 *   the build ends, at the module's import. The registry is a test artifact,
 *   not app code; a build that does not bundle it never fails on an import
 *   esbuild drops.
 *
 * What it does not do: the artifact scan (`RETAINED_ATTRIBUTE` and friends) is
 * the Vite adapter's, because it inspects Rollup's emitted chunks and HTML. An
 * esbuild user who needs the same verdict runs `generate-registry check` plus a
 * grep over the output, or uses the Vite adapter.
 */

import { readFileSync } from 'node:fs';
import { dirname, relative, resolve as resolvePath } from 'node:path';
import { parseForwardEntries } from '../cli/forward';
import { loadTypescript, type Ts } from '../cli/tsload';
import type { Diagnostic } from '../cli/diagnostics';
import { flagVariant, isOwnStrippable, pathKey } from '../vite/paths';
import { analyzeMacroProject, formatDiagnostics, type ProjectModule } from '../vite/project';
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
    readonly bundle?: boolean;
    readonly plugins?: readonly unknown[];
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
  /** Optional, as 2.0.1 typed this slice without it: a build that lacks it gets 2.0.1's load-time registry refusal. */
  onEnd?(callback: () => EsbuildEndResult | null): void;
}

/** Errors that fail the build, each placed where its location says. */
export interface EsbuildEndResult {
  // Mutable, as esbuild's own `OnEndResult` types it, or the plugin stops being an esbuild `Plugin`.
  readonly errors: { readonly text: string; readonly location: { readonly file: string; readonly line: number; readonly column: number } }[];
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

const format = formatDiagnostics;

/** True when a relative specifier from `importer` names the registry as 2.0.1 matched it: as written, or with `.ts` or `.tsx`. */
const namesRegistry = (importer: string, specifier: string, registry: string): boolean => {
  if (!specifier.startsWith('.')) return false;
  const target = pathKey(resolvePath(dirname(importer), specifier));
  return target === registry || `${target}.ts` === registry || `${target}.tsx` === registry;
};

/** Where a module imports the registry, 1-based line and 0-based column as esbuild places a message, and 2.0.1's diagnostic for it. */
interface RegistryImport {
  readonly line: number;
  readonly column: number;
  readonly diagnostic: Diagnostic;
}

/**
 * The module's first relative `import` of the generated registry, as 2.0.1
 * matched it, `import type` included. Whether a path to it is bundled is
 * esbuild's call, made when it resolves the path: an import it erases never is.
 */
const registryImportOf = (ts: Ts, sourceFile: import('typescript').SourceFile, file: string, registry: string): RegistryImport | undefined => {
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    if (!namesRegistry(file, statement.moduleSpecifier.text, registry)) continue;
    const pos = sourceFile.getLineAndCharacterOfPosition(statement.getStart(sourceFile));
    return {
      line: pos.line + 1,
      column: pos.character,
      diagnostic: {
        code: 'MACRO_REGISTRY_IMPORT',
        location: `${file}:${pos.line + 1}:${pos.character + 1}`,
        message:
          'the generated registry is a test artifact: app code must not import it, or the module that reads test IDs ships to production. Import it from your tests instead',
      },
    };
  }
  return undefined;
};

const REGISTRY_REFUSAL =
  '[playwright-elements/testids] macro build failed: [MACRO_REGISTRY_IMPORT] esbuild bundles the generated registry through this import, from a module that imports it: it is a test artifact, and app code that imports it ships the module that reads test IDs to production. Import it from your tests instead';

const BUNDLED_REFUSAL =
  '[playwright-elements/testids] macro build failed: [MACRO_REGISTRY_IMPORT] esbuild bundled the generated registry, and this module imports it: it is a test artifact, and app code that imports it ships the module that reads test IDs to production. Import it from your tests instead';

export function testIdsPlugin(options: EsbuildPluginOptions = {}): EsbuildPlugin {
  const forwardEntries = parseForwardEntries(options.forward ?? []);
  if (forwardEntries.errors.length) throw new Error(`[playwright-elements/testids] ${forwardEntries.errors.join('; ')}`);
  const plugin: EsbuildPlugin = {
    name: 'playwright-elements-testids',
    // esbuild calls setup once per build or context, so a plugin shared by two builds keeps their state apart.
    setup(build) {
      // Read once per build: the environment cannot change mid-build, and both
      // hooks must answer with the same lane.
      const strip = stripLane(options);
      /** Per-file program data: the checker is what makes a keyed stamp provable. */
      let program = new Map<string, ProjectModule>();
      let ts: Ts | undefined;
      let root = process.cwd();
      let registry = '';
      /**
       * The modules loaded in this build that import the registry by a relative
       * path. esbuild resolves a module's imports after it loads the module, and
       * only the imports it keeps.
       */
      let importers = new Map<string, RegistryImport>();
      /** The importers already refused at a path esbuild followed. */
      let refused = new Set<string>();
      /** Whether esbuild loaded the registry into this build, by whatever path. */
      let bundled = false;
      /**
       * esbuild hands this plugin a path only while it bundles and no plugin before
       * this one answers it first. Otherwise a module that imports the registry is
       * refused when it loads, as 2.0.1 refused it.
       */
      let resolving = false;
      const judgeRegistryImport = (sourceFile: import('typescript').SourceFile, file: string): void => {
        const found = ts && registryImportOf(ts, sourceFile, file, registry);
        if (!found) return;
        if (!resolving) throw new Error(`[playwright-elements/testids] macro build failed:\n${format([found.diagnostic])}`);
        importers.set(file, found);
      };
      build.onStart(async () => {
        root = pathKey(build.initialOptions.absWorkingDir ?? process.cwd());
        registry = pathKey(resolvePath(root, options.registry ?? 'src/testIds/registry.generated.ts'));
        ts = await loadTypescript();
        importers = new Map();
        refused = new Set();
        bundled = false;
        resolving = build.initialOptions.bundle === true && build.initialOptions.plugins?.[0] === plugin && typeof build.onEnd === 'function';
        const analysis = analyzeMacroProject(ts, root, registry, forwardEntries.entries);
        program = analysis.modules;
        if (analysis.diagnostics.length) {
          throw new Error(`[playwright-elements/testids] macro build failed:\n${format(analysis.diagnostics)}`);
        }
      });
      // A path esbuild resolves by a spelling no hook here can compare (a `.js`
      // specifier, an alias, a glob), or from another module, still bundles the
      // registry: a module 2.0.1 refused is then refused at its import, as it was.
      build.onEnd?.(() => {
        if (!bundled) return null;
        const errors = [...importers]
          .filter(([file]) => !refused.has(file))
          .map(([file, found]) => ({ text: BUNDLED_REFUSAL, location: { file: relative(root, file).replace(/\\/g, '/'), line: found.line, column: found.column } }));
        return errors.length ? { errors } : null;
      });
      // Go regexps have no non-capturing groups, so this filter is what
      // esbuild can compile. The importer check keeps a consumer module that
      // happens to spell `./flag` untouched.
      build.onResolve({ filter: /^\.\/flag(\.js)?$/ }, (args) => {
        const from = pathKey(args.importer.split('?')[0]);
        if (!isOwnStrippable(from)) return null;
        return { path: flagVariant(from, strip) };
      });
      // Every relative path, as 2.0.1 read them: whether one names the registry is
      // a path comparison, which no filter on the text can make (case, symlinks).
      build.onResolve({ filter: /^\./ }, (args) => {
        if (!importers.size) return null;
        const importer = pathKey(args.importer.split('?')[0]);
        if (!importers.has(importer) || !namesRegistry(importer, args.path, registry)) return null;
        refused.add(importer);
        // With no stack frame to read a location from, esbuild places the error
        // at the import it was resolving, which no hook argument names.
        const refusal = new Error(REGISTRY_REFUSAL);
        refusal.stack = `${refusal.name}: ${refusal.message}`;
        throw refusal;
      });
      build.onLoad({ filter: /\.[cm]?[jt]sx?$/ }, async (args) => {
        if (!ts) return null;
        const file = pathKey(args.path);
        if (file === registry) bundled = true;
        if (file.includes('node_modules') || /\.d\.[cm]?ts$/.test(file)) return null;
        // TypeScript reads a file without its byte-order mark; the comparison and the edits need the same text.
        const code = readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
        const known = program.get(file);
        const current = known && known.sourceFile.text === code ? known : undefined;
        if (isMacroModuleId(file)) {
          const sourceFile = current ? current.sourceFile : parseJsxModule(ts, file, code);
          judgeRegistryImport(sourceFile, file);
          const result = transformMacroModule(
            ts,
            code,
            file,
            MACRO_DEFAULT_ATTRIBUTE,
            strip,
            sourceFile,
            current?.checker,
            current !== undefined,
            current?.forward ?? (forwardEntries.entries.length ? 'unread' : undefined),
            true,
          );
          if (result.errors.length) {
            throw new Error(`[playwright-elements/testids] macro build failed:\n${format(result.errors)}`);
          }
          if (result.code === null) return null;
          return { contents: result.code, loader: /\.jsx$/.test(file) ? 'jsx' : 'tsx' };
        }
        if (!isMacroScriptId(file)) return null;
        judgeRegistryImport(current ? current.sourceFile : parseModule(ts, file, code), file);
        const rewritten = forceHelperModule(ts, code, MACRO_DEFAULT_ATTRIBUTE, strip, current);
        if (rewritten === null) return null;
        return { contents: rewritten, loader: /\.js$/.test(file) ? 'js' : 'ts' };
      });
    },
  };
  return plugin;
}
