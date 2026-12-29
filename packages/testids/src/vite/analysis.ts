/**
 * The node-only glue the bundler adapters share (node-only entry points:
 * webpack, rsbuild, nuxt's webpack path, next, esbuild).
 *
 * The analysis (`cli/stamps.ts`, `vite/project.ts`) and the transform
 * (`vite/macro.ts`) know nothing about a bundler; this module is the slice
 * that does, held once instead of copied into every adapter: the lane
 * precedence, the default registry path, the module-path tests, the
 * registry-import refusal, the failure formatting, the `forward` parsing and
 * the analysis cache. It imports no bundler and no framework, so the
 * subpath-purity gate keeps passing.
 */

import { dirname, resolve as resolvePath } from 'node:path';
import type { Diagnostic } from '../cli/diagnostics';
import { parseForwardEntries, type ForwardEntry } from '../cli/forward';
import { loadTypescript, type Ts } from '../cli/tsload';
import { pathKey } from './paths';
import { analyzeMacroProject, formatDiagnostics, type ProjectModule } from './project';

/** The generated module's default path, relative to the project root. */
export const DEFAULT_REGISTRY = 'src/testIds/registry.generated.ts';

/** Project source modules the adapters transform. */
export const MODULE_TEST = /\.[cm]?[jt]sx?$/;
/** A module inside `node_modules` is a dependency, never a project source. */
export const NODE_MODULES_PATH = /[\\/]node_modules[\\/]/;
/** Any `lib/flag.js`; the loaders keep only this package's, by its manifest. */
export const FLAG_MODULE_PATH = /[\\/]lib[\\/]flag\.js$/;
/** A declaration file is never transformed. */
export const DECLARATION_PATH = /\.d\.[cm]?ts$/;

/** The registry's absolute id (`pathKey`), from the project root and the option. */
export const resolveRegistryPath = (root: string, registry?: string): string =>
  pathKey(resolvePath(root, registry ?? DEFAULT_REGISTRY));

/**
 * The lane: the explicit option, then `PE_TESTIDS` (`off` strips, `on` keeps),
 * then the bundler's own signal, which the caller passes as `fallback`
 * (webpack's `mode !== 'development'`, Rsbuild's `action !== 'dev'`, Next.js's
 * `!dev`, esbuild's `true` — "a build strips"). One precedence, every adapter.
 */
export const resolveStripLane = (lane: 'strip' | 'keep' | undefined, fallback: boolean): boolean => {
  if (lane !== undefined) return lane === 'strip';
  const flag = process.env.PE_TESTIDS;
  if (flag === 'off') return true;
  if (flag === 'on') return false;
  return fallback;
};

/** Parses `--forward`-style entries, throwing on a malformed one. */
export const parseForwardOrThrow = (forward: readonly string[]): readonly ForwardEntry[] => {
  const parsed = parseForwardEntries(forward);
  if (parsed.errors.length) throw new Error(`[playwright-elements/testids] ${parsed.errors.join('; ')}`);
  return parsed.entries;
};

/** The error a macro build fails with: one indented `file:line:col` block. */
export const macroBuildFailed = (diagnostics: readonly Diagnostic[]): Error =>
  new Error(`[playwright-elements/testids] macro build failed:\n${formatDiagnostics(diagnostics)}`);

/** True when the module imports the generated registry into the browser graph. */
export const importsRegistry = (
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
    // The specifier may or may not carry the extension (the bundlers resolve both).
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

/** The result of the whole-project analysis, shared between an adapter's hooks. */
export interface AdapterAnalysis {
  readonly modules: Map<string, ProjectModule>;
  readonly ts: Ts;
  readonly root: string;
  readonly registry: string;
  readonly strip: boolean;
  readonly forwardEntries: readonly ForwardEntry[];
}

/**
 * The analysis cache, keyed by `root\0registry\0strip\0forward`: bundlers run
 * loaders/transforms in one process, so a second build with the same options
 * reuses the analysis — and a failed one rethrows the cached error. A build
 * with different options gets a different key and re-analyses.
 */
const analysisCache = new Map<string, AdapterAnalysis | Error>();

export const analysisCacheKey = (root: string, registry: string, strip: boolean, forward: readonly string[]): string =>
  `${root}\0${registry}\0${strip}\0${forward.join(',')}`;

export const cachedAnalysis = async (
  root: string,
  registry: string,
  strip: boolean,
  forward: readonly string[],
): Promise<AdapterAnalysis> => {
  const key = analysisCacheKey(root, registry, strip, forward);
  const cached = analysisCache.get(key);
  if (cached instanceof Error) throw cached;
  if (cached) return cached;

  try {
    const forwardEntries = parseForwardOrThrow(forward);
    const ts = await loadTypescript();
    const result = analyzeMacroProject(ts, root, registry, forwardEntries);
    if (result.diagnostics.length) throw macroBuildFailed(result.diagnostics);
    const analysis: AdapterAnalysis = { modules: result.modules, ts, root, registry, strip, forwardEntries };
    analysisCache.set(key, analysis);
    return analysis;
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error));
    analysisCache.set(key, err);
    throw err;
  }
};
