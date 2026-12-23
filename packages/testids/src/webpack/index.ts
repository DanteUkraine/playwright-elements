/**
 * The webpack adapter (node-only entry point).
 *
 * Two ways to use it:
 *
 * - **Plugin** (recommended, zero-config): `new TestIdsWebpackPlugin(options)`
 *   runs the whole-project analysis when the build starts and injects the
 *   loader into webpack's module rules.
 * - **Loader** (manual): add `'@playwright-elements/testids/webpack/loader'`
 *   to a `module.rules` entry with `enforce: 'pre'`. The loader transforms
 *   each module with the shared macro transform; without the plugin the
 *   whole-project analysis does not run, so project-wide diagnostics
 *   (duplicate paths, hand-written DOM writes) are not reported.
 *
 * The adapter is typed structurally against webpack's hook shapes, exactly as
 * the Vite, esbuild and Next.js adapters type theirs, so the package declares
 * no `webpack` dependency.
 *
 * @packageDocumentation
 */

export { TestIdsWebpackPlugin } from './plugin';
export type { WebpackCompilerLike, HookLike } from './plugin';
export type { WebpackLoaderContext, WebpackAnalysisResult } from './types';
export type { WebpackTestIdsOptions } from './options';
