/**
 * The caret rule the published-surface check applies to the root's range on
 * testids, apart from the script so a test can load it without running it.
 */

import semver from 'semver';

/**
 * Why `version` does not satisfy the caret range `declared`, or undefined when
 * it does, judged by npm's `semver` package under its strict grammar. Build
 * metadata is ignored, and a prerelease satisfies only a floor that is a
 * prerelease of the same version (`^2.1.0-rc.1` admits `2.1.0-rc.2`; `^2.0.0`
 * admits no prerelease). The range must be one caret followed by a digit, so it
 * has an upper bound (`^x` has none); this rule, not semver, refuses the
 * spellings semver reads with another character there (`^=2.0.0`, `^v2.0.0`).
 * A range semver's strict grammar rejects is refused rather than judged, though
 * npm reads some of them loosely when it installs (`^02.0.0`).
 */
export const caretFailure = (declared, version) => {
  if (typeof declared !== 'string' || !/^\^\d[0-9A-Za-z.+-]*$/.test(declared) || semver.validRange(declared) === null) {
    return `playwright-elements must depend on a caret version of testids, found ${JSON.stringify(declared)}`;
  }
  if (semver.valid(version) === null) return `testids ${JSON.stringify(version)} is not a semver version`;
  return semver.satisfies(version, declared) ? undefined : `testids ${version} does not satisfy the root's ${declared}`;
};
