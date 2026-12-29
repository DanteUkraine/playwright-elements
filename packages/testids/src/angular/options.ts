/**
 * Options for the Angular adapter (node-only).
 *
 * Angular 17+ builds with esbuild; the adapter is the esbuild plugin with
 * Angular-specific documentation and defaults. The options are the esbuild
 * adapter's options — same fields, same precedence.
 */

export interface AngularTestIdsOptions {
  /**
   * The lane, when the build knows it better than the environment does.
   *
   * Angular's esbuild builder hands the plugin no command, so the default
   * ("a build strips") would strip test IDs from `ng serve` bundles. Pass
   * `lane: 'keep'` for the dev-server configuration in `angular.json`, or
   * set `PE_TESTIDS=on` for the E2E lane.
   *
   * Precedence: `lane`, then `PE_TESTIDS`, then "a build strips" — the same
   * order the esbuild adapter uses.
   */
  readonly lane?: 'strip' | 'keep';
  /**
   * Path of the generated module, relative to the project root, so a build
   * that bundles it is refused. Default: `src/testIds/registry.generated.ts`.
   */
  readonly registry?: string;
  /**
   * Components that pass a stamp on to the one DOM element they render, as
   * `<module>#<export>`. Give `generate-registry` the same entries
   * (`--forward`), or the registry refuses the stamps this build accepts.
   */
  readonly forward?: readonly string[];
}
