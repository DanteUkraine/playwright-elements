/**
 * The caret rule the published-surface check applies to the root's range on
 * testids, apart from the script so a test can load it without running it.
 */

/**
 * Why `version` does not satisfy the caret range `declared` as npm reads it, or
 * undefined when it does. A caret admits no change to the floor's first
 * non-zero part: ^2.0.0 stops below 3.0.0, ^0.4.0 below 0.5.0. npm admits a
 * prerelease only against a floor with a prerelease on the same version, which
 * this does not judge, so a prerelease is refused.
 */
export const caretFailure = (declared, version) => {
  const floor = typeof declared === 'string' ? /^\^(\d+)\.(\d+)\.(\d+)(?:-.+)?$/.exec(declared) : null;
  if (!floor) return `playwright-elements must depend on a caret version of testids, found ${JSON.stringify(declared)}`;
  const release = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!release) return `testids ${version} is not a release version: npm's caret admits a prerelease only against a floor with one on the same version, which this check does not judge`;
  const [major, minor, patch] = release.slice(1, 4).map(Number);
  const [floorMajor, floorMinor, floorPatch] = floor.slice(1, 4).map(Number);
  const atLeast =
    major > floorMajor || (major === floorMajor && (minor > floorMinor || (minor === floorMinor && patch >= floorPatch)));
  const belowNext =
    floorMajor > 0 ? major === floorMajor : floorMinor > 0 ? major === 0 && minor === floorMinor : major === 0 && minor === 0 && patch === floorPatch;
  return atLeast && belowNext ? undefined : `testids ${version} does not satisfy the root's ${declared}`;
};
