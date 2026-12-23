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
import type { WebpackLoaderContext, WebpackAnalysisResult } from './types';
import type { WebpackTestIdsOptions } from './options';

const MODULE_TEST = /\.[cm]?[jt]sx?$/;
const FOREIGN = /[\\/]node_modules[\\/]/;
const FLAG_PATH = /[\\/]lib[\\/]flag\.js$/;
const DECLARATION = /\.d\.[cm]?ts$/;

/** The lane: the explicit option, then `PE_TESTIDS`, then webpack's `mode`. */
const stripLane = (options: WebpackTestIdsOptions, mode: string | undefined): boolean => {
  if (options.lane !== undefined) return options.lane === 'strip';
  const flag = process.env.PE_TESTIDS;
  if (flag === 'off') return true;
  if (flag === 'on') return false;
  return mode !== 'development';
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
 * The analysis cache, keyed by `root\0registry\0strip\0forward`. The plugin
 * passes its own analysis through `options.__analysis`; a loader used
 * standalone runs and caches its own here. A second build with different
 * options gets a different key and re-analyses.
 */
const analysisCache = new Map<string, WebpackAnalysisResult | Error>();

const analysisKey = (root: string, registry: string, strip: boolean, forward: readonly string[]): string =>
  `${root}\0${registry}\0${strip}\0${forward.join(',')}`;

const getAnalysis = async (
  options: WebpackTestIdsOptions,
  rootContext: string,
  mode: string | undefined,
): Promise<WebpackAnalysisResult> => {
  // The plugin's analysis, when the plugin is in the build.
  const provided = (options as { __analysis?: WebpackAnalysisResult }).__analysis;
  if (provided) return provided;

  const root = pathKey(options.root ?? rootContext ?? process.cwd());
  const strip = stripLane(options, mode);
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
    const analysis: WebpackAnalysisResult = {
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

function testIdsWebpackLoader(this: WebpackLoaderContext, source: string, inputMap?: unknown): void {
  const done = this.async();
  const options = this.getOptions();
  const file = pathKey(this.resourcePath);

  // The lane flag of this package, swapped for the constant the lane decided:
  // a browser bundle has no `process.env` to read it from.
  if (FLAG_PATH.test(file)) {
    if (!isOwnPackageFile(file)) return done(null, source, inputMap);
    const strip = stripLane(options, this.mode);
    return done(null, readFileSync(flagVariant(file, strip), 'utf8'));
  }

  // This package's own modules (a workspace link puts them outside node_modules).
  if (isOwnPackageFile(file)) return done(null, source, inputMap);

  // Only project modules are transformed; everything else passes through.
  if (FOREIGN.test(file) || DECLARATION.test(file) || !MODULE_TEST.test(file)) {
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
    if (registryImport) return done(failed([registryImport]));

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
      if (result.errors.length) return done(failed(result.errors));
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
