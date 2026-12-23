/**
 * The Angular adapter (node-only): `testIdsPlugin(options)`.
 *
 * Angular 17+ builds with esbuild (the `application` and `browser-esbuild`
 * builders). The adapter is the esbuild plugin — the same transform, the
 * same analysis, the same lane-flag swap — re-exported with Angular-specific
 * option types and setup documentation. No code is duplicated: the esbuild
 * adapter (`/esbuild`) is the implementation, this entry point is the
 * Angular-flavoured surface.
 *
 * Two ways to wire it into an Angular project:
 *
 * - **`@angular-builders/custom-esbuild`** (recommended): add the plugin to
 *   the builder's `plugins` array in `angular.json`:
 *
 *   ```json
 *   {
 *     "builder": "@angular-builders/custom-esbuild:application",
 *     "options": {
 *       "browser": "src/main.ts",
 *       "plugins": ["@playwright-elements/testids/angular"]
 *     },
 *     "configurations": {
 *       "development": { "plugins": [["@playwright-elements/testids/angular", { "lane": "keep" }]] }
 *     }
 *   }
 *   ```
 *
 * - **Direct esbuild** (custom build pipeline): import `testIdsPlugin` from
 *   this entry point and add it to the esbuild `plugins` array, exactly as
 *   with `/esbuild`.
 *
 * The plugin is typed structurally against esbuild's hook shapes, so the
 * package declares no `esbuild` or `@angular-devkit` dependency.
 *
 * @packageDocumentation
 */

import { testIdsPlugin as esbuildTestIdsPlugin } from '../esbuild/index';
import type { EsbuildPlugin, EsbuildPluginOptions } from '../esbuild/index';
import type { AngularTestIdsOptions } from './options';

/**
 * The esbuild plugin, typed with Angular's option surface. The implementation
 * is the esbuild adapter's — same transform, same analysis, same guarantees.
 *
 * Angular's esbuild builder hands a plugin no `command`, so `ng serve` is the
 * same build as `ng build` and the default ("a build strips") would strip
 * test IDs from a dev-server bundle. Pass `lane: 'keep'` in the development
 * configuration of `angular.json`, or set `PE_TESTIDS=on` for the E2E lane.
 */
export function testIdsPlugin(options: AngularTestIdsOptions = {}): EsbuildPlugin {
  const esbuildOptions: EsbuildPluginOptions = {
    ...(options.lane !== undefined ? { lane: options.lane } : {}),
    ...(options.registry !== undefined ? { registry: options.registry } : {}),
    ...(options.forward !== undefined ? { forward: options.forward } : {}),
  };
  return esbuildTestIdsPlugin(esbuildOptions);
}

export type { AngularTestIdsOptions } from './options';
export type { EsbuildPlugin, EsbuildPluginOptions, EsbuildBuild, EsbuildLoadResult, EsbuildResolveResult } from '../esbuild/index';
