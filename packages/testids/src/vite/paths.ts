import { readFileSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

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

const IDENTITY = new Map<string, boolean>();

/** True when `dir` is the root of a copy of this package, by its manifest name. */
const isOwnPackageRoot = (dir: string): boolean => {
  const known = IDENTITY.get(dir);
  if (known !== undefined) return known;
  let own = false;
  try {
    const manifest = JSON.parse(readFileSync(resolve(dir, 'package.json'), 'utf8')) as { name?: unknown };
    own = manifest.name === '@playwright-elements/testids';
  } catch {
    own = false;
  }
  IDENTITY.set(dir, own);
  return own;
};

/**
 * True when `file` sits in the published `lib/` of a copy of this package -
 * runtime module, declaration file or adapter alike.
 */
export const isOwnPackageFile = (file: string): boolean => {
  const marker = '/lib/';
  const at = file.lastIndexOf(marker);
  return at !== -1 && isOwnPackageRoot(file.slice(0, at));
};

/**
 * True when `file` is the `lib/strippable.js` of a copy of this package.
 *
 * Identity, not a fixed path: a workspace checkout, a pnpm store link, a nested
 * duplicate and an installed tarball all spell the path differently and read
 * the same manifest. A resolver that has to recognise the package's own module
 * (the lane flag redirect) must not depend on where the copy happens to live.
 */
export const isOwnStrippable = (file: string): boolean =>
  file.endsWith('/lib/strippable.js') && isOwnPackageFile(file);

/** The lane flag variant next to an owner module: the strip decision as a module. */
export const flagVariant = (owner: string, strip: boolean): string =>
  pathKey(dirname(owner), strip ? 'flag.strip.js' : 'flag.keep.js');
