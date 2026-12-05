import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';

const realpath = (p: string): string => {
  try {
    // The native call resolves 8.3 short names (RUNNER~1) and drive-letter case
    // to the on-disk form; the JS fallback is used where native is unavailable.
    return (realpathSync.native ?? realpathSync)(p);
  } catch {
    return p; // not on disk (yet): the resolved spelling is the best key we have
  }
};

/**
 * Canonical key for every file path the analysis and the hooks compare. Vite
 * hands module ids to `transform` realpathed and posix-spelled, while
 * `config.root`, the entry scan and the TypeScript resolver each produce their
 * own spelling - on Windows these can differ in separators, drive-letter case
 * and even long-vs-short (8.3) name segments after a realpath, so a `Map` key
 * must not depend on the spelling. Routing every path through the native
 * realpath plus posix separators makes all spellings of one file converge.
 */
export const pathKey = (...parts: string[]): string => realpath(resolve(...parts)).replace(/\\/g, '/');
