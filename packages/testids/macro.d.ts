/**
 * Ambient types for the reserved `testIdProps` JSX macro (macro mode).
 *
 * Reference this file ONCE in the product's type environment, e.g. in
 * `src/vite-env.d.ts`:
 *
 * ```ts
 * /// <reference types="@playwright-elements/testids/macro" />
 * ```
 *
 * or via tsconfig: `"compilerOptions": { "types": ["@playwright-elements/testids/macro"] }`.
 *
 * After that, components use the stamp with NO test-ID imports:
 *
 * ```tsx
 * <section {...testIdProps("watchlist.root")} />
 * <li {...testIdProps("watchlist.row", rowKey)}>{title}</li>
 * ```
 *
 * The build plugin (`testIdsPlugin({ macro: true })` from
 * `@playwright-elements/testids/vite`) provides the runtime in dev, the E2E
 * build and the production build; no global browser function is installed.
 * tsc alone only checks these types — it does not install the plugin, so CI
 * must verify the real build entry point (see docs/test_ids.md).
 *
 * The name is reserved: shadowing, aliasing or calling it in any other
 * position is a build/CLI error in macro mode. The legacy imported
 * `testIdProps(id, attr?)` helper from `@playwright-elements/testids` is a
 * separate, still-supported API; a local import shadows this global in that
 * file only.
 */
declare function testIdProps(path: string, key?: string): Record<string, string>;
