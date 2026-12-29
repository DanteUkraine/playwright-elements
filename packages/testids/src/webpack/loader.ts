/**
 * The webpack loader (node-only).
 *
 * Thin on purpose, exactly as the Next.js loader is: the whole-project
 * analysis runs once — by the plugin at `beforeRun`/`watchRun`, or by the
 * loader itself on first load when used standalone — and each module is
 * rewritten by the shared transform. The stamp is removed in a stripping
 * build and rewritten to `stampProps(...)` in a keeping one.
 *
 * The loader handles two kinds of modules:
 *
 * - the lane flag (`lib/flag.js` of this package): swapped for the constant
 *   variant the lane decided, so `omitTestIdAttribute` decides as the build
 *   did and no `process.env` read survives into the browser bundle;
 * - project modules (`.ts`/`.tsx`/`.js`/`.jsx` outside `node_modules`): the
 *   shared macro transform, plus a refusal when the module imports the
 *   generated registry into the browser graph.
 *
 * The analysis is cached at module level, keyed by root + registry + lane:
 * webpack runs loaders in the same process unless `thread-loader` is used,
 * and a second build with different options re-analyses.
 *
 * Typed structurally against webpack's loader context: importing `webpack`
 * would make it a peer dependency, and the package declares none beyond
 * TypeScript.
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
  resolveRegistryPath,
  resolveStripLane,
  type AdapterAnalysis,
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
import type { WebpackLoaderContext, WebpackAnalysisResult } from './types';
import type { WebpackTestIdsOptions } from './options';

/**
 * The plugin's analysis when the plugin is in the build, else the shared
 * module-level cache (keyed by root+registry+lane+forward) that a standalone
 * loader fills on first load. A second build with different options gets a
 * different key and re-analyses.
 */
const getAnalysis = async (
  options: WebpackTestIdsOptions,
  rootContext: string,
  mode: string | undefined,
): Promise<WebpackAnalysisResult> => {
  const provided = (options as { __analysis?: AdapterAnalysis }).__analysis;
  if (provided) return provided;

  const root = pathKey(options.root ?? rootContext ?? process.cwd());
  const strip = resolveStripLane(options.lane, mode !== 'development');
  const registry = resolveRegistryPath(root, options.registry);
  return cachedAnalysis(root, registry, strip, options.forward ?? []);
};

function testIdsWebpackLoader(this: WebpackLoaderContext, source: string, inputMap?: unknown): void {
  const done = this.async();
  const options = this.getOptions();
  const file = pathKey(this.resourcePath);

  // The lane flag of this package, swapped for the constant the lane decided:
  // a browser bundle has no `process.env` to read it from. The lane is the
  // plugin analysis's when the plugin ran (single source); standalone the
  // loader resolves it from the option, the env and webpack's mode.
  if (FLAG_MODULE_PATH.test(file)) {
    if (!isOwnPackageFile(file)) return done(null, source, inputMap);
    const provided = (options as { __analysis?: AdapterAnalysis }).__analysis;
    const strip = provided ? provided.strip : resolveStripLane(options.lane, this.mode !== 'development');
    return done(null, readFileSync(flagVariant(file, strip), 'utf8'));
  }

  // This package's own modules (a workspace link puts them outside node_modules).
  if (isOwnPackageFile(file)) return done(null, source, inputMap);

  // Only project modules are transformed; everything else passes through.
  if (NODE_MODULES_PATH.test(file) || DECLARATION_PATH.test(file) || !MODULE_TEST.test(file)) {
    return done(null, source, inputMap);
  }

  void (async () => {
    const analysis = await getAnalysis(options, this.rootContext, this.mode);
    const { ts, strip, registry } = analysis;
    const code = readFileSync(this.resourcePath, 'utf8').replace(/^\uFEFF/, '');

    const known = analysis.modules.get(file);
    const current = known && known.sourceFile.text === code ? known : undefined;

    // Refuse a registry import before any transform.
    const sourceFile = current?.sourceFile ?? (isMacroModuleId(file) ? parseJsxModule(ts, file, code) : parseModule(ts, file, code));
    const registryImport = importsRegistry(ts, sourceFile, file, registry);
    if (registryImport) return done(macroBuildFailed([registryImport]));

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
      if (result.errors.length) return done(macroBuildFailed(result.errors));
      if (result.code === null) return done(null, source, inputMap);
      return done(null, result.code);
    }

    if (!isMacroScriptId(file)) return done(null, source, inputMap);
    const rewritten = forceHelperModule(ts, code, MACRO_DEFAULT_ATTRIBUTE, strip, current);
    if (rewritten === null) return done(null, source, inputMap);
    return done(null, rewritten);
  })().catch((error: Error) => done(error));
}

export = testIdsWebpackLoader;
