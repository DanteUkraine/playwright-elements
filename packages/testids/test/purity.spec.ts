/**
 * The package surface, frozen.
 *
 * 2.0 deletes and restructures: these lists are the §4 survivor set, and a new
 * export or a re-added 1.x name fails here before it reaches a consumer.
 */

import { test, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

const pkgRoot = resolve(__dirname, '..');
const lib = (entry: string): string[] =>
  execFileSync(process.execPath, ['-e', `console.log(Object.keys(require(${JSON.stringify(resolve(pkgRoot, 'lib', entry))})).sort().join(','))`], {
    encoding: 'utf8',
    // Playwright colours its own output; a coloured child would turn "2" into
    // escape codes and the assertion into a puzzle.
    env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' },
  })
    .trim()
    .split(',');

const STAMP = [
  'STAMP_KEY_SEPARATOR',
  'STAMP_RESERVED_SEGMENTS',
  'STAMP_VALUE_PREFIX',
  'TEST_ID_MACRO_NAME',
  'assertNoDuplicateStamps',
  'encodeStampValue',
  'findDuplicateStampValues',
  'findDuplicateStamps',
  'isStampPath',
  'parseStampValue',
  'stampExactSelector',
  'stampFamilySelector',
  'stampId',
  'stampProps',
  'stampSelector',
  'validateStampKey',
  'validateStampPath',
];

test('the stamp entry exports exactly the survivor list', () => {
  expect(lib('stamp.js')).toEqual(STAMP);
});

test('the strippable entry exports exactly three names', () => {
  expect(lib('strippable.js')).toEqual(['TEST_IDS_ENABLED', 'omitTestIdAttribute', 'testIds']);
});

test('the root entry is the union of the two', () => {
  expect(lib('index.js')).toEqual([...new Set([...STAMP, 'TEST_IDS_ENABLED', 'omitTestIdAttribute', 'testIds'])].sort());
});

test('loading the stamp or the strippable entry pulls two modules and no dependency', () => {
  for (const entry of ['stamp', 'strippable']) {
    const loaded = execFileSync(
      process.execPath,
      ['-e', `const b=Object.keys(require.cache).length;require(${JSON.stringify(resolve(pkgRoot, 'lib', `${entry}.js`))});console.log(Object.keys(require.cache).length-b)`],
      { encoding: 'utf8', env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' } },
    ).trim();
    expect(loaded, `${entry} loaded ${loaded} modules`).toBe('2');
  }
});

test('the manifest has no runtime dependencies and no deleted subpath', () => {
  const manifest = require(resolve(pkgRoot, 'package.json')) as { dependencies?: Record<string, string>; exports: Record<string, unknown> };
  expect(manifest.dependencies ?? {}).toEqual({});
  expect(Object.keys(manifest.exports).sort()).toEqual(['.', './package.json', './stamp', './strippable', './vite']);
});
