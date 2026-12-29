/**
 * The Nuxt adapter (node-only): a Nuxt module that wires the shared macro
 * transform into Nuxt's build.
 *
 * Nuxt 3+ builds with Vite by default; the module hooks `vite:extendConfig`
 * and appends the existing Vite plugin (`testIdsPlugin` from `/vite`), which
 * carries the whole transform — project analysis, stamp rewrite, lane flag
 * swap, artifact scan. Nuxt projects on webpack are covered through the
 * `webpack:config` hook, which appends the webpack adapter's loader rule.
 *
 * The module is a plain function in the classic Nuxt module format — no
 * `defineNuxtModule` wrapper, no `@nuxt/kit` import — so the package declares
 * no Nuxt dependency. Nuxt calls it with the module's inline options and the
 * Nuxt instance:
 *
 * ```ts
 * // nuxt.config.ts
 * export default defineNuxtConfig({
 *   modules: ['@playwright-elements/testids/nuxt'],
 *   testIds: { forward: ['./app/components/NavLink.vue#default'] },
 * });
 * ```
 *
 * Options are read from the module's inline options, then from the
 * `testIds` key of the Nuxt config, then from defaults.
 */

import { resolve as resolvePath } from 'node:path';
import { testIdsPlugin } from '../vite/index';
import type { NuxtTestIdsOptions } from './options';
import type { NuxtLike, NuxtModule, ViteConfigLike, WebpackConfigLike } from './types';

const CONFIG_KEY = 'testIds';
const WEBPACK_LOADER = resolvePath(__dirname, '..', 'webpack', 'loader.js');

/** Reads the module options: inline options, then the Nuxt config key, then defaults. */
const resolveOptions = (inlineOptions: Record<string, unknown>, nuxt: NuxtLike): NuxtTestIdsOptions => {
  const fromConfig = (nuxt.options as Record<string, unknown>)[CONFIG_KEY] as NuxtTestIdsOptions | undefined;
  return { ...fromConfig, ...inlineOptions } as NuxtTestIdsOptions;
};

const testIdsNuxtModule: NuxtModule = (inlineOptions, nuxt) => {
  const options = resolveOptions(inlineOptions, nuxt);

  // Vite builds (the Nuxt 3+ default): append the Vite plugin. The plugin
  // detects the lane from Vite's own command (serve keeps, build strips) and
  // has no `lane` option of its own, so a Nuxt-level `lane` is applied
  // through `PE_TESTIDS`, which the plugin reads when the build runs — the
  // hook executes at config time, before that read. Lane outranks the
  // environment, exactly as on the webpack path below.
  nuxt.hooks.hook('vite:extendConfig', (config: ViteConfigLike) => {
    if (options.lane !== undefined) process.env.PE_TESTIDS = options.lane === 'strip' ? 'off' : 'on';
    const viteOptions: { registry?: string; forward?: readonly string[] } = {};
    if (options.registry !== undefined) viteOptions.registry = options.registry;
    if (options.forward !== undefined) viteOptions.forward = options.forward;
    config.plugins = config.plugins ?? [];
    config.plugins.push(testIdsPlugin(viteOptions));
  });

  // Webpack builds (Nuxt 2, or Nuxt 3 with vite: false): append the webpack
  // adapter's loader rule. The loader runs its own analysis on first load.
  nuxt.hooks.hook('webpack:config', (configs: WebpackConfigLike[]) => {
    for (const config of configs) {
      const module = (config.module ??= { rules: [] });
      const rules = (module.rules ??= []);
      rules.push({
        test: /\.[cm]?[jt]sx?$/,
        exclude: /[\\/]node_modules[\\/]/,
        enforce: 'pre',
        use: [{ loader: WEBPACK_LOADER, options }],
      });
      rules.push({
        test: /[\\/]lib[\\/]flag\.js$/,
        enforce: 'pre',
        use: [{ loader: WEBPACK_LOADER, options }],
      });
    }
  });
};

export default testIdsNuxtModule;
export { testIdsNuxtModule };
export type { NuxtTestIdsOptions } from './options';
export type { NuxtLike, NuxtModule, NuxtConfigLike, NuxtHooksLike, ViteConfigLike, WebpackConfigLike } from './types';
