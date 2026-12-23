/**
 * Options for the Rsbuild adapter (node-only).
 *
 * The adapter is typed structurally against Rsbuild's plugin API shapes,
 * exactly as the other adapters type theirs, so the package declares no
 * `@rsbuild/core` dependency.
 */

export interface RsbuildTestIdsOptions {
  /**
   * The lane, when the build knows it better than the environment does.
   *
   * Precedence: `lane`, then `PE_TESTIDS`, then Rsbuild's action
   * (`dev` keeps, `build` strips) — the same order the other adapters use.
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
  /**
   * The project directory (default: Rsbuild's root, then the working
   * directory).
   */
  readonly root?: string;
}
