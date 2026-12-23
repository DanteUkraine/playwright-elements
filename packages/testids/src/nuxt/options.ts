/**
 * Options for the Nuxt adapter (node-only).
 *
 * The adapter is typed structurally against Nuxt's module and hook shapes,
 * exactly as the other adapters type theirs, so the package declares no
 * `@nuxt/kit` dependency.
 */

export interface NuxtTestIdsOptions {
  /**
   * The lane, when the build knows it better than the environment does.
   *
   * Precedence: `lane`, then `PE_TESTIDS`, then the Nuxt build command
   * (`dev` keeps, `build` strips) — the same order the other adapters use.
   * When unset, the lane is delegated to the Vite plugin, which detects it
   * from Vite's own `command`.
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
