/**
 * The lane flag, in the one place that reads the environment.
 *
 * Both inputs are read as literal member expressions, one assignment each, at
 * the top level of the module. That spelling is the whole contract: a bundler
 * replaces `process.env.NODE_ENV` and `process.env.PE_TESTIDS` by matching those
 * expressions, and it only matches them where they appear literally. An alias -
 * `const env = process.env` - defeats every `define`, which is how a `vite build`
 * shipped the attribute for a whole release: the alias reached the bundle as
 * `typeof process < "u" ? {} : void 0`, `NODE_ENV` never folded, and a browser
 * with no `process` read the flag as "enabled".
 *
 * The order is:
 *
 * 1. `PE_TESTIDS=on|off` - an explicit lane, for the E2E build and for a dev
 *    loop. In a browser bundle this comes from a `define`, not from the shell.
 * 2. `NODE_ENV !== 'production'` - what every mainstream bundler already folds:
 *    `vite build` -> "production", `vite dev` -> "development", Next the same.
 * 3. Nothing known. In Node (tests, SSR, the CLI) that means "enabled", so a
 *    test process without `NODE_ENV` keeps its IDs. In a browser it means the
 *    bundle carried no define at all, and the safe answer is "disabled": a
 *    production artifact is the one place an attribute must never appear, and
 *    a dev loop that wants IDs has the two switches above.
 *
 * The build adapters do not rely on any of this: they resolve `./flag` to
 * `./flag.strip` or `./flag.keep`, an unconditional constant, so a build with
 * the plugin never depends on how the bundler treats `process`. This module is
 * the runtime-mode path - no plugin - and the two agree on the answer.
 */

let peTestIds: string | undefined;
let nodeEnv: string | undefined;
try {
  peTestIds = process.env.PE_TESTIDS;
} catch {
  // A browser with no bundler define: `process` is not defined at all.
  peTestIds = undefined;
}
try {
  nodeEnv = process.env.NODE_ENV;
} catch {
  nodeEnv = undefined;
}

/** Node the runtime, not a browser that happens to shim `process`. */
const inNode = typeof process !== 'undefined' && typeof process.version === 'string';

/**
 * The lane this copy of the package runs in: `PE_TESTIDS` wins, then
 * `NODE_ENV`, then "the environment is known" - Node enables, a bare browser
 * bundle disables. A constant of the module, folded by the bundler.
 */
export const TEST_IDS_ENABLED: boolean =
  peTestIds === 'on' ? true : peTestIds === 'off' ? false : nodeEnv === undefined ? inNode : nodeEnv !== 'production';
