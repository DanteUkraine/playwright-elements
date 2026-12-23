/**
 * The webpack plugin (node-only): `new TestIdsWebpackPlugin(options)`.
 *
 * Two jobs:
 *
 * 1. Runs the whole-project analysis once when the build starts
 *    (`beforeRun`/`watchRun`): path grammar, duplicate sites, `stampId`
 *    calls, hand-written DOM writes, forwarding entries. A diagnostic fails
 *    the build with `file:line:col` before webpack compiles a module.
 * 2. Appends a `module.rules` entry that routes project sources through the
 *    loader, so a project that adds the plugin gets the transform without
 *    touching `module.rules` by hand. The analysis result is passed to the
 *    loader through the rule's options, so every module is judged against
 *    the same program.
 *
 * Typed structurally against webpack's compiler and hook shapes: importing
 * `webpack` would make it a peer dependency, and the package declares none
 * beyond TypeScript.
 */

import { resolve as resolvePath } from 'node:path';
import { parseForwardEntries, type ForwardEntry } from '../cli/forward';
import { loadTypescript } from '../cli/tsload';
import { pathKey } from '../vite/paths';
import { analyzeMacroProject, formatDiagnostics, type ProjectAnalysis } from '../vite/project';
import type { WebpackTestIdsOptions } from './options';
import type { WebpackAnalysisResult } from './types';

/** The slice of webpack's compiler this adapter uses. */
export interface WebpackCompilerLike {
  readonly context: string;
  readonly mode?: 'development' | 'production' | 'none';
  readonly options: {
    module?: { rules?: unknown[] };
  };
  readonly hooks: {
    readonly beforeRun: HookLike<[WebpackCompilerLike]>;
    readonly watchRun: HookLike<[WebpackCompilerLike]>;
  };
}

/** The slice of a tappable hook this adapter uses. */
export interface HookLike<T extends unknown[]> {
  tap(name: string, fn: (...args: T) => void): void;
  tapPromise(name: string, fn: (...args: T) => Promise<void>): void;
}

const PLUGIN_NAME = 'PlaywrightElementsTestIdsPlugin';
const LOADER_PATH = resolvePath(__dirname, 'loader.js');

/** The lane: the explicit option, then `PE_TESTIDS`, then webpack's `mode`. */
const stripLane = (options: WebpackTestIdsOptions, mode: string | undefined): boolean => {
  if (options.lane !== undefined) return options.lane === 'strip';
  const flag = process.env.PE_TESTIDS;
  if (flag === 'off') return true;
  if (flag === 'on') return false;
  return mode !== 'development';
};

const failed = (diagnostics: readonly import('../cli/diagnostics').Diagnostic[]): Error =>
  new Error(`[playwright-elements/testids] macro build failed:\n${formatDiagnostics(diagnostics)}`);

export class TestIdsWebpackPlugin {
  private readonly options: WebpackTestIdsOptions;
  private readonly forwardEntries: { readonly entries: readonly ForwardEntry[]; readonly errors: readonly string[] };
  private analysis: WebpackAnalysisResult | undefined;

  constructor(options: WebpackTestIdsOptions = {}) {
    this.options = options;
    this.forwardEntries = parseForwardEntries(options.forward ?? []);
    if (this.forwardEntries.errors.length) {
      throw new Error(`[playwright-elements/testids] ${this.forwardEntries.errors.join('; ')}`);
    }
  }

  apply(compiler: WebpackCompilerLike): void {
    const root = pathKey(this.options.root ?? compiler.context ?? process.cwd());
    const strip = stripLane(this.options, compiler.mode);
    const registry = pathKey(resolvePath(root, this.options.registry ?? 'src/testIds/registry.generated.ts'));
    const plugin = this;

    const analyze = async (): Promise<void> => {
      const ts = await loadTypescript();
      const result: ProjectAnalysis = analyzeMacroProject(ts, root, registry, plugin.forwardEntries.entries);
      if (result.diagnostics.length) throw failed(result.diagnostics);
      plugin.analysis = {
        modules: result.modules,
        ts,
        root,
        registry,
        strip,
        forwardEntries: plugin.forwardEntries.entries,
      };
    };

    compiler.hooks.beforeRun.tapPromise(PLUGIN_NAME, analyze);
    compiler.hooks.watchRun.tapPromise(PLUGIN_NAME, analyze);

    // Append the loader rule. `enforce: 'pre'` runs it before other loaders,
    // so it reads the module as it is on disk — the analysed text. The
    // analysis is read lazily through a getter: `beforeRun` fills it before
    // any module is loaded, and the loader sees the same object.
    const module = (compiler.options.module ??= { rules: [] });
    const rules = (module.rules ??= []);
    const loaderOptions = {
      ...this.options,
      get __analysis(): WebpackAnalysisResult | undefined {
        return plugin.analysis;
      },
    };
    rules.push({
      test: /\.[cm]?[jt]sx?$/,
      exclude: /[\\/]node_modules[\\/]/,
      enforce: 'pre',
      use: [{ loader: LOADER_PATH, options: loaderOptions }],
    });

    // The flag module swap: a rule that matches this package's `lib/flag.js`
    // routes it through the loader, which returns the lane's constant variant.
    rules.push({
      test: /[\\/]lib[\\/]flag\.js$/,
      enforce: 'pre',
      use: [{ loader: LOADER_PATH, options: { ...this.options } }],
    });
  }
}
