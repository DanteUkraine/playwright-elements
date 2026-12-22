/**
 * The published-surface check's caret rule, tested without packing: the root's
 * caret on testids must admit the version the same release ships. The expected
 * answers are those of npm's semver package under its strict grammar, written
 * out here.
 */
import { test, expect } from '@playwright/test';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

interface SurfaceModule {
  caretFailure(declared: unknown, version: string): string | undefined;
}

const SCRIPT = resolve(__dirname, '../../../test/ci/caret.mjs');

const load = async (): Promise<SurfaceModule> => (await import(pathToFileURL(SCRIPT).href)) as unknown as SurfaceModule;

test('a caret admits its floor and what follows, up to the next change of its first non-zero part, as npm\'s semver reads it', async () => {
  const { caretFailure } = await load();
  const admitted: Record<string, boolean> = {
    '^2.0.0 2.0.0': true,
    '^2.0.0 2.1.0': true,
    '^2.0.0 2.99.99': true,
    '^2.0.0 3.0.0': false,
    '^2.0.0 3.0.0-rc.1': false,
    '^2.1.0 2.0.9': false,
    '^2.1.1 2.1.0': false,
    '^0.4.0 0.4.7': true,
    '^0.4.0 0.5.0': false,
    '^0.4.0 1.4.0': false,
    '^0.0.3 0.0.3': true,
    '^0.0.3 0.0.4': false,
    '^2 2.5.0': true,
    '^2 3.0.0': false,
    '^2.0 2.5.0': true,
    '^0.x 0.9.0': true,
    '^0.x 1.0.0': false,
    // Build metadata takes no part in precedence, on either side.
    '^2.0.0 2.1.0+build.5': true,
    '^2.0.0+build.1 2.1.0': true,
  };
  const seen = Object.fromEntries(Object.keys(admitted).map((pair) => {
    const [declared, version] = pair.split(' ');
    return [pair, caretFailure(declared, version) === undefined];
  }));
  expect(seen).toEqual(admitted);
  expect(caretFailure('^2.0.0', '3.0.0')).toBe("testids 3.0.0 does not satisfy the root's ^2.0.0");
});

test('a prerelease satisfies only a floor that is a prerelease of the same version, as npm\'s semver reads it', async () => {
  const { caretFailure } = await load();
  const admitted: Record<string, boolean> = {
    '^2.1.0-rc.1 2.1.0-rc.1': true,
    '^2.1.0-rc.1 2.1.0-rc.2': true,
    '^2.1.0-rc1 2.1.0-rc1': true,
    '^2.1.0-rc.1 2.1.0': true,
    '^2.1.0-rc.1 2.2.0': true,
    '^2.0.0-rc.1 2.0.0': true,
    '^2.1.0-rc.2 2.1.0-rc.1': false,
    '^2.1.0-rc.1 2.2.0-rc.1': false,
    '^2.0.0 2.1.0-rc.1': false,
    '^2.0.0 2.0.0-rc.1': false,
  };
  const seen = Object.fromEntries(Object.keys(admitted).map((pair) => {
    const [declared, version] = pair.split(' ');
    return [pair, caretFailure(declared, version) === undefined];
  }));
  expect(seen).toEqual(admitted);
});

test('a range that is not one valid caret on a numeric major, and a version that is not valid semver, are refused rather than judged', async () => {
  const { caretFailure } = await load();
  // `^x` and its kin are valid ranges with no upper bound, and `^=2.0.0` one this rule refuses for the
  // character after the caret; the others are no caret, or not strict semver.
  for (const declared of ['^x', '^X', '^x.x.x', '^*', '~2.0.0', '>=2.0.0', '2.0.0', '^2.0.0 || ^3.0.0', '^2.0.0||>=1.0.0', '^02.0.0', '^2.0.0-01', '^=2.0.0', '^', '*', 'latest', undefined]) {
    expect(caretFailure(declared, '2.1.0'), String(declared)).toBe(`playwright-elements must depend on a caret version of testids, found ${JSON.stringify(declared)}`);
  }
  for (const version of ['02.1.0', '2.1', '2.1.0-01', 'v2.1.0.0', '']) {
    expect(caretFailure('^2.0.0', version), version).toBe(`testids ${JSON.stringify(version)} is not a semver version`);
  }
});
