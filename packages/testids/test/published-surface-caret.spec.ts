/**
 * The published-surface check's caret rule, tested without packing: the root's
 * `^x.y.z` on testids must admit the version the same release ships, as npm
 * reads the range.
 */
import { test, expect } from '@playwright/test';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

interface SurfaceModule {
  caretFailure(declared: unknown, version: string): string | undefined;
}

const SCRIPT = resolve(__dirname, '../../../test/ci/caret.mjs');

const load = async (): Promise<SurfaceModule> => (await import(pathToFileURL(SCRIPT).href)) as unknown as SurfaceModule;

test('a caret admits its floor and what follows, up to the next change of its first non-zero part, as npm reads it', async () => {
  const { caretFailure } = await load();
  const pairs: readonly (readonly [unknown, string])[] = [
    ['^2.0.0', '2.0.0'],
    ['^2.0.0', '2.1.0'],
    ['^2.0.0', '2.99.99'],
    ['^2.0.0', '3.0.0'],
    ['^2.1.0', '2.0.9'],
    ['^2.1.1', '2.1.0'],
    ['^0.4.0', '0.4.7'],
    ['^0.4.0', '0.5.0'],
    ['^0.4.0', '1.4.0'],
    ['^0.0.3', '0.0.3'],
    ['^0.0.3', '0.0.4'],
    ['^2.0.0-rc.1', '2.0.0'],
  ];
  const admitted = Object.fromEntries(pairs.map(([declared, version]) => [`${String(declared)} ${version}`, caretFailure(declared, version) === undefined]));
  expect(admitted).toEqual({
    '^2.0.0 2.0.0': true,
    '^2.0.0 2.1.0': true,
    '^2.0.0 2.99.99': true,
    '^2.0.0 3.0.0': false,
    '^2.1.0 2.0.9': false,
    '^2.1.1 2.1.0': false,
    '^0.4.0 0.4.7': true,
    '^0.4.0 0.5.0': false,
    '^0.4.0 1.4.0': false,
    '^0.0.3 0.0.3': true,
    '^0.0.3 0.0.4': false,
    '^2.0.0-rc.1 2.0.0': true,
  });
  expect(caretFailure('^2.0.0', '3.0.0')).toBe("testids 3.0.0 does not satisfy the root's ^2.0.0");
});

test('a range that is not a caret, and a prerelease, are refused rather than judged', async () => {
  const { caretFailure } = await load();
  expect(caretFailure('~2.0.0', '2.0.0')).toMatch(/must depend on a caret version of testids, found "~2\.0\.0"/);
  expect(caretFailure(undefined, '2.0.0')).toMatch(/must depend on a caret version of testids, found undefined/);
  expect(caretFailure('^2.0.0', '2.1.0-rc.1')).toMatch(/testids 2\.1\.0-rc\.1 is not a release version/);
});
