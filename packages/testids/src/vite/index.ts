/**
 * Vite adapter for @playwright-elements/testids (node-only entry point).
 *
 * `testIdsPlugin({ strip: 'strict' })` removes test-ID metadata from
 * production bundles at the AST level (before JSX lowering): supported
 * `testIdProps` spreads, `testIdValue` bindings, `defineTestId` declarations
 * and their imports. Anything it cannot prove safe fails the strict build
 * with coordinates.
 *
 * The plugin is typed structurally so this package stays zero-dependency;
 * it is assignable to Vite's `Plugin` type in the consumer project.
 *
 * @packageDocumentation
 */

/** Options for {@link testIdsPlugin}. */
export interface TestIdsPluginOptions {
  /**
   * `strip: 'strict'` removes all supported test-ID code and metadata in
   * build mode and fails on anything it cannot prove safe.
   */
  readonly strip?: 'strict';
  /** Test ID attribute to police (default `data-testid`). */
  readonly attribute?: string;
}

/** Minimal structural shape of a Vite plugin used by this adapter. */
export interface TestIdsVitePlugin {
  readonly name: string;
  readonly enforce: 'pre';
  config?: (config: unknown) => unknown;
  transform?: (code: string, id: string) => { code: string; map?: null } | null;
}

/**
 * Creates the Vite plugin. Stage 0 skeleton: validates options and returns a
 * well-formed plugin; the strict transform lands with stage 3.
 *
 * @example
 * ```ts
 * import { defineConfig } from 'vite';
 * import react from '@vitejs/plugin-react';
 * import { testIdsPlugin } from '@playwright-elements/testids/vite';
 *
 * export default defineConfig({
 *   plugins: [testIdsPlugin({ strip: 'strict' }), react()],
 * });
 * ```
 */
export const testIdsPlugin = (options: TestIdsPluginOptions = {}): TestIdsVitePlugin => {
  const attribute = options.attribute ?? 'data-testid';
  if (!/^data-[a-z][a-z0-9_-]*$/.test(attribute)) {
    throw new Error(`[playwright-elements/testids] invalid test ID attribute: ${attribute}`);
  }
  return {
    name: 'playwright-elements-testids',
    enforce: 'pre',
    transform: () => null,
  };
};
