/**
 * The lane flag, in the one place that reads the environment.
 *
 * Node (tests, SSR, the CLI): `PE_TESTIDS` overrides in both directions,
 * otherwise `NODE_ENV !== 'production'` decides.
 *
 * A browser bundle never runs this copy. It has no `process` at all, and no
 * `define` can remove the `typeof process` guard below - Vite defines
 * `process.env` and `process.env.NODE_ENV` as literals and the guard still
 * short-circuits, so a bundled copy would report "enabled" in every artifact.
 * The build adapters therefore resolve this module to `./flag.strip` or
 * `./flag.keep`, an unconditional constant the minifier folds, and the flag the
 * browser sees is the lane the build chose - not an environment variable.
 */

const ENV: Record<string, string | undefined> | undefined =
  typeof process !== 'undefined' && process.env ? process.env : undefined;

/** R5 - the active mode, so a consumer can assert on it. */
export const TEST_IDS_ENABLED: boolean =
  ENV?.PE_TESTIDS === 'on' ? true : ENV?.PE_TESTIDS === 'off' ? false : ENV?.NODE_ENV !== 'production';
