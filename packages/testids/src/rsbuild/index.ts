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
import { flagVariant, isOwnPackageFile, pathKey } from '../vite/paths';
import {
  cachedAnalysis,
  DECLARATION_PATH,
  FLAG_MODULE_PATH,
  importsRegistry,
  macroBuildFailed,
  MODULE_TEST,
  NODE_MODULES_PATH,
  parseForwardOrThrow,
  resolveRegistryPath,
  resolveStripLane,
} from '../vite/analysis';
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
import type { RsbuildPlugin, RsbuildPluginApi, RsbuildTransformContext } from './types';

/** The analysis cache, keyed by `root\0registry\0strip\0forward`, shared with the webpack loader. */
const getAnalysis = async (
  options: RsbuildTestIdsOptions,
  rootPath: string | undefined,
  action: string | undefined,
) => {
  const root = pathKey(options.root ?? rootPath ?? process.cwd());
  const strip = resolveStripLane(options.lane, action !== 'dev');
  const registry = resolveRegistryPath(root, options.registry);
  return cachedAnalysis(root, registry, strip, options.forward ?? []);
};

/** The module path from an Rsbuild transform context. */
const modulePath = (context: RsbuildTransformContext): string | undefined => {
  const raw = context.resourcePath ?? context.resource;
  return raw ? pathKey(raw.split('?')[0]) : undefined;
};

export function pluginTestIds(options: RsbuildTestIdsOptions = {}): RsbuildPlugin {
  parseForwardOrThrow(options.forward ?? []);

  return {
    name: 'playwright-elements-testids',
    setup(api: RsbuildPluginApi) {
      const action = api.context.action;
      const rootPath = api.context.rootPath;
      const strip = resolveStripLane(options.lane, action !== 'dev');

      // Run the whole-project analysis before the build starts, so a
      // diagnostic fails with file:line:col before any module is compiled.
      api.onBeforeBuild(async () => {
        await getAnalysis(options, rootPath, action);
      });

      // Swap this package's lane flag for the constant variant the lane
      // decided: a browser bundle has no `process.env` to read it from.
      api.transform({
        test: FLAG_MODULE_PATH,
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
          if (NODE_MODULES_PATH.test(file) || DECLARATION_PATH.test(file)) return undefined;
          if (isOwnPackageFile(file)) return undefined;

          const analysis = await getAnalysis(options, rootPath, action);
          const { ts, registry } = analysis;
          const code = content.replace(/^\uFEFF/, '');

          const known = analysis.modules.get(file);
          const current = known && known.sourceFile.text === code ? known : undefined;

          // Refuse a registry import before any transform.
          const sourceFile = current?.sourceFile ?? (isMacroModuleId(file) ? parseJsxModule(ts, file, code) : parseModule(ts, file, code));
          const registryImport = importsRegistry(ts, sourceFile, file, registry);
          if (registryImport) throw macroBuildFailed([registryImport]);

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
            if (result.errors.length) throw macroBuildFailed(result.errors);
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
} from './types';
