/**
 * The Vite adapter's lane flag redirect, at the resolver level.
 *
 * The flag cannot come from the environment inside a bundle: a browser has no
 * `process`, and no `define` survives the `typeof process` guard, so a bundled
 * copy of `flag.js` reports "enabled" in every artifact. The adapter therefore
 * resolves the package's own `./flag` import to a constant variant. These are
 * the three properties that redirect depends on.
 */

import { test, expect } from '@playwright/test';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { testIdsPlugin } from '../src/vite/index';

const lib = resolve(__dirname, '..', 'lib');
const STRIPPABLE = resolve(lib, 'strippable.js');

const plugin = () => testIdsPlugin();

/** The lane is read from `PE_TESTIDS`; a test sets it and the helper restores it. */
const inLane = (value: string | undefined, body: () => void): void => {
  const before = process.env.PE_TESTIDS;
  if (value === undefined) delete process.env.PE_TESTIDS;
  else process.env.PE_TESTIDS = value;
  try {
    body();
  } finally {
    if (before === undefined) delete process.env.PE_TESTIDS;
    else process.env.PE_TESTIDS = before;
  }
};

test('the stripping lane resolves the flag to the constant', () => {
  inLane(undefined, () => {
    expect(plugin().resolveId('./flag', STRIPPABLE)).toBe(resolve(lib, 'flag.strip.js'));
    expect(plugin().resolveId('./flag.js', STRIPPABLE)).toBe(resolve(lib, 'flag.strip.js'));
  });
});

test('the E2E lane resolves the flag to the constant that keeps it', () => {
  inLane('on', () => {
    expect(plugin().resolveId('./flag', STRIPPABLE)).toBe(resolve(lib, 'flag.keep.js'));
  });
});

test('only this package\'s own flag import is redirected', () => {
  inLane(undefined, () => {
    // A consumer module that happens to spell `./flag` keeps its own meaning,
    // and this package's other relative imports are left alone.
    expect(plugin().resolveId('./flag', resolve(__dirname, 'fixtures/consumer.ts'))).toBeNull();
    expect(plugin().resolveId('./stamp', STRIPPABLE)).toBeNull();
    expect(plugin().resolveId('./flag')).toBeNull();
  });
});

test('both variants exist and are the constants they claim to be', () => {
  for (const [file, expected] of [
    ['flag.strip.js', false],
    ['flag.keep.js', true],
  ] as const) {
    const path = resolve(lib, file);
    expect(existsSync(path)).toBe(true);
    expect((require(path) as { TEST_IDS_ENABLED: boolean }).TEST_IDS_ENABLED).toBe(expected);
  }
});
