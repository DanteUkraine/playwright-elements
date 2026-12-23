/**
 * The Rsbuild adapter (node-only): `pluginTestIds(options)`.
 *
 * Rsbuild is Rspack-based; its plugin API exposes `api.transform` for module
 * content transforms and `api.onBeforeBuild` for build-start hooks. The
 * adapter uses both:
 *
 * - `onBeforeBuild` runs the whole-project analysis (path grammar, duplicate
 *   sites, `stampId` calls, hand-written DOM writes, forwarding entries) and
 *   fails with `file:line:col` before Rsbuild compiles a module.
 * - `api.transform` with `enforce: 'pre'` rewrites each project module with
 *   the shared macro transform — the stamp is removed in a stripping build
 *   and rewritten to `stampProps(...)` in a keeping one — and swaps this
 *   package's `lib/flag.js` for the lane's constant variant, so
 *   `omitTestIdAttribute` decides as the build did.
 *
 * The analysis is cached at module level, keyed by root + registry + lane +
 * forward, exactly as the webpack loader caches its own.
 *
 * Typed structurally against Rsbuild's plugin API shapes: importing
 * `@rsbuild/core` would make it a dependency, and the package declares none
 * beyond TypeScript.
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve as resolvePath } from 'node:path';
import type { Diagnostic } from '../cli/diagnostics';
import { parseForwardEntries } from '../cli/forward';
import { loadTypescript, type Ts } from '../cli/tsload';
import { flagVariant, isOwnPackageFile, pathKey } from '../vite/paths';
import { analyzeMacroProject, formatDiagnostics } from '../vite/project';
import {
  forceHelperModule,
  isMacroModuleId,
  isMacroScriptId,
  MACRO_DEFAULT_ATTRIBUTE,
  parseJsxModule,
  parseModule,
  transformMacroModule,
} from '../vite/macro';
import type { RsbuildTestIdsOptions } from './options';
import type { RsbuildAnalysisResult, RsbuildPlugin, RsbuildPluginApi, RsbuildTransformContext } from './types';

const MODULE_TEST = /\.[cm]?[jt]sx?$/;
const FOREIGN = /[\\/]node_modules[\\/]/;
const FLAG_PATH = /[\\/]lib[\\/]flag\.js$/;
const DECLARATION = /\.d\.[cm]?ts$/;

/** The lane: the explicit option, then `PE_TESTIDS`, then Rsbuild's action. */
const stripLane = (options: RsbuildTestIdsOptions, action: string | undefined): boolean => {
  if (options.lane !== undefined) return options.lane === 'strip';
  const flag = process.env.PE_TESTIDS;
  if (flag === 'off') return true;
  if (flag === 'on') return false;
  return action !== 'dev';
};

/** True when the module imports the generated registry into the browser graph. */
const importsRegistry = (
  ts: Ts,
  sourceFile: import('typescript').SourceFile,
  file: string,
  registry: string,
): Diagnostic | undefined => {
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const specifier = statement.moduleSpecifier.text;
    if (!specifier.startsWith('.')) continue;
    const target = pathKey(resolvePath(dirname(file), specifier));
    if (target !== registry && `${target}.ts` !== registry && `${target}.tsx` !== registry) continue;
    const pos = sourceFile.getLineAndCharacterOfPosition(statement.getStart(sourceFile));
    return {
      code: 'MACRO_REGISTRY_IMPORT',
      location: `${file}:${pos.line + 1}:${pos.character + 1}`,
      message:
        'the generated registry is a test artifact: app code must not import it, or the module that reads test IDs ships to production. Import it from your tests instead',
    };
  }
  return undefined;
};

const failed = (diagnostics: readonly Diagnostic[]): Error =>
  new Error(`[playwright-elements/testids] macro build failed:\n${formatDiagnostics(diagnostics)}`);

/**
 * The analysis cache, keyed by `root\0registry\0strip\0forward`. A second
 * build with different options gets a different key and re-analyses.
 */
const analysisCache = new Map<string, RsbuildAnalysisResult | Error>();

const analysisKey = (root: string, registry: string, strip: boolean, forward: readonly string[]): string =>
  `${root}\0${registry}\0${strip}\0${forward.join(',')}`;

const getAnalysis = async (
  options: RsbuildTestIdsOptions,
  rootPath: string | undefined,
  action: string | undefined,
): Promise<RsbuildAnalysisResult> => {
  const root = pathKey(options.root ?? rootPath ?? process.cwd());
  const strip = stripLane(options, action);
  const registry = pathKey(resolvePath(root, options.registry ?? 'src/testIds/registry.generated.ts'));
  const forward = options.forward ?? [];
  const key = analysisKey(root, registry, strip, forward);

  const cached = analysisCache.get(key);
  if (cached instanceof Error) throw cached;
  if (cached) return cached;

  try {
    const forwardEntries = parseForwardEntries(forward);
    if (forwardEntries.errors.length) {
      throw new Error(`[playwright-elements/testids] ${forwardEntries.errors.join('; ')}`);
    }
    const ts = await loadTypescript();
    const result = analyzeMacroProject(ts, root, registry, forwardEntries.entries);
    if (result.diagnostics.length) throw failed(result.diagnostics);
    const analysis: RsbuildAnalysisResult = {
      modules: result.modules,
      ts,
      root,
      registry,
      strip,
      forwardEntries: forwardEntries.entries,
    };
    analysisCache.set(key, analysis);
    return analysis;
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error));
    analysisCache.set(key, err);
    throw err;
  }
};

/** The module path from an Rsbuild transform context. */
const modulePath = (context: RsbuildTransformContext): string | undefined => {
  const raw = context.resourcePath ?? context.resource;
  return raw ? pathKey(raw.split('?')[0]) : undefined;
};

export function pluginTestIds(options: RsbuildTestIdsOptions = {}): RsbuildPlugin {
  const forwardEntries = parseForwardEntries(options.forward ?? []);
  if (forwardEntries.errors.length) {
    throw new Error(`[playwright-elements/testids] ${forwardEntries.errors.join('; ')}`);
  }

  return {
    name: 'playwright-elements-testids',
    setup(api: RsbuildPluginApi) {
      const action = api.context.action;
      const rootPath = api.context.rootPath;
      const strip = stripLane(options, action);

      // Run the whole-project analysis before the build starts, so a
      // diagnostic fails with file:line:col before any module is compiled.
      api.onBeforeBuild(async () => {
        await getAnalysis(options, rootPath, action);
      });

      // Swap this package's lane flag for the constant variant the lane
      // decided: a browser bundle has no `process.env` to read it from.
      api.transform({
        test: FLAG_PATH,
        enforce: 'pre',
        transform: async (_content, context) => {
          const file = modulePath(context);
          if (!file || !isOwnPackageFile(file)) return undefined;
          return { code: readFileSync(flagVariant(file, strip), 'utf8') };
        },
      });

      // Transform project modules with the shared macro transform.
      api.transform({
        test: MODULE_TEST,
        enforce: 'pre',
        transform: async (content, context) => {
          const file = modulePath(context);
          if (!file) return undefined;
          if (FOREIGN.test(file) || DECLARATION.test(file)) return undefined;
          if (isOwnPackageFile(file)) return undefined;

          const analysis = await getAnalysis(options, rootPath, action);
          const { ts, registry } = analysis;
          const code = content.replace(/^\uFEFF/, '');

          const known = analysis.modules.get(file);
          const current = known && known.sourceFile.text === code ? known : undefined;

          // Refuse a registry import before any transform.
          const sourceFile = current?.sourceFile ?? (isMacroModuleId(file) ? parseJsxModule(ts, file, code) : parseModule(ts, file, code));
          const registryImport = importsRegistry(ts, sourceFile, file, registry);
          if (registryImport) throw failed([registryImport]);

          if (isMacroModuleId(file)) {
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
              true,
            );
            if (result.errors.length) throw failed(result.errors);
            if (result.code === null) return undefined;
            return { code: result.code };
          }

          if (!isMacroScriptId(file)) return undefined;
          const rewritten = forceHelperModule(ts, code, MACRO_DEFAULT_ATTRIBUTE, strip, current);
          if (rewritten === null) return undefined;
          return { code: rewritten };
        },
      });
    },
  };
}

export type { RsbuildTestIdsOptions } from './options';
export type {
  RsbuildAnalysisResult,
  RsbuildPlugin,
  RsbuildPluginApi,
  RsbuildPluginContext,
  RsbuildTransformContext,
  RspackConfigLike,
} from './types';
