/**
 * The package surface, frozen.
 *
 * 2.0 deletes and restructures: these lists are the §4 survivor set, and a new
 * export or a re-added 1.x name fails here before it reaches a consumer.
 */

import { test, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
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

test('loading the stamp or the strippable entry pulls only package modules, no dependency', () => {
  // `strippable` pulls three: the attribute constant, the lane flag and itself.
  // The flag is a module on purpose - the build adapters swap THAT module for a
  // constant, so the lane cannot be decided by a `process` a browser lacks.
  for (const [entry, expected] of [
    ['stamp', '2'],
    ['strippable', '3'],
  ] as const) {
    const loaded = execFileSync(
      process.execPath,
      ['-e', `const b=Object.keys(require.cache).length;require(${JSON.stringify(resolve(pkgRoot, 'lib', `${entry}.js`))});console.log(Object.keys(require.cache).length-b)`],
      { encoding: 'utf8', env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' } },
    ).trim();
    expect(loaded, `${entry} loaded ${loaded} modules`).toBe(expected);
  }
});

test('the manifest has no runtime dependencies and no deleted subpath', () => {
  const manifest = require(resolve(pkgRoot, 'package.json')) as { dependencies?: Record<string, string>; exports: Record<string, unknown> };
  expect(manifest.dependencies ?? {}).toEqual({});
  expect(Object.keys(manifest.exports).sort()).toEqual([
    '.',
    './angular',
    './esbuild',
    './macro',
    './next',
    './nuxt',
    './package.json',
    './rsbuild',
    './stamp',
    './strippable',
    './vite',
    './webpack',
    './webpack/loader',
  ]);
});

test('the macro entry declares the ambient stamp and ships nothing else', () => {
  const declaration = readFileSync(resolve(pkgRoot, 'lib/macro.d.ts'), 'utf8');
  expect(declaration).toContain('declare global');
  expect(declaration).toContain('function testIdProps(path: string, key?: string): Record<string, string>;');
  // Types only: the runtime file must not export a callable that would let a
  // consumer import the macro and believe the build will rewrite it.
  const runtime = readFileSync(resolve(pkgRoot, 'lib/macro.js'), 'utf8');
  expect(runtime).not.toMatch(/function\s+testIdProps/);
  expect(runtime).not.toMatch(/exports\.\w+ =/);
});

test('the next entry exports exactly withTestIds', () => {
  expect(lib('next/index.js')).toEqual(['withTestIds']);
});

test('the webpack entry exports exactly TestIdsWebpackPlugin', () => {
  expect(lib('webpack/index.js')).toEqual(['TestIdsWebpackPlugin']);
});

test('the rsbuild entry exports exactly pluginTestIds', () => {
  expect(lib('rsbuild/index.js')).toEqual(['pluginTestIds']);
});

test('the nuxt entry exports exactly the module function (default + named)', () => {
  expect(lib('nuxt/index.js')).toEqual(['default', 'testIdsNuxtModule']);
});

test('the angular entry exports exactly testIdsPlugin', () => {
  expect(lib('angular/index.js')).toEqual(['testIdsPlugin']);
});

test('the adapters and the loaders load alone and pull no bundler or framework module', () => {
  for (const entry of ['vite/index.js', 'esbuild/index.js', 'next/index.js', 'next/loader.js', 'webpack/index.js', 'webpack/loader.js', 'rsbuild/index.js', 'nuxt/index.js', 'angular/index.js']) {
    const loaded = execFileSync(
      process.execPath,
      [
        '-e',
        `const before = new Set(Object.keys(require.cache));
require(${JSON.stringify(resolve(pkgRoot, 'lib', entry))});
const added = Object.keys(require.cache).filter((m) => !before.has(m)).map((m) => m.replace(/\\\\/g, '/'));
const bad = added.filter((m) => m.includes('node_modules/vite/') || m.includes('node_modules/esbuild/') || m.includes('node_modules/react/') || m.includes('node_modules/@vitejs') || m.includes('node_modules/next/') || m.includes('node_modules/webpack/') || m.includes('node_modules/@rsbuild/') || m.includes('node_modules/@rspack/') || m.includes('node_modules/nuxt/') || m.includes('node_modules/@nuxt/') || m.includes('node_modules/@angular') || m.includes('node_modules/@angular-devkit/'));
console.log(bad.join(','));`,
      ],
      { encoding: 'utf8', env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' } },
    ).trim();
    expect(loaded, `${entry} loaded ${loaded}`).toBe('');
  }
});
