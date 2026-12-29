/**
 * Options for the webpack adapter (node-only).
 *
 * The adapter is typed structurally against webpack's loader and plugin hook
 * shapes, exactly as the esbuild and Next.js adapters type theirs, so the
 * package declares no `webpack` dependency and works with whichever webpack
 * the project builds with.
 */

export interface WebpackTestIdsOptions {
  /**
   * The lane, when the build knows it better than the environment does.
   *
   * Precedence: `lane`, then `PE_TESTIDS`, then webpack's `mode`
   * (`development` keeps, `production` strips) — the same order the Vite and
   * esbuild adapters use.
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
   * The project directory (default: the webpack context, then the working
   * directory). A build started elsewhere passes it explicitly.
   */
  readonly root?: string;
}
