/**
 * The final HTML is scanned in memory, not only on disk.
 *
 * A `transformIndexHtml` hook with `order: 'post'` (ours or another plugin's)
 * rewrites the page after every earlier hook, and with `build.write: false`
 * nothing is ever written to disk — so the only place the final HTML exists is
 * the bundle. The plugin's `generateBundle` runs with `order: 'post'`, after
 * vite:build-html emitted the asset with every hook applied, and the asset scan
 * there refuses the policed attribute. Both Vite 8 and Vite 5.4.21 are exercised,
 * because the HTML emission pipeline differs between them.
 */

import { test, expect } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { generate, scaffold } from './strict-lanes';
import { materializePackageLink, prepareToolchain, type FixtureApp } from './toolchain';

const PKG_ROOT = resolve(__dirname, '..');
const FIXTURES = join(__dirname, 'fixtures');
const VITE5_CACHE = resolve(__dirname, '../../../node_modules/.cache/pe-testids-toolchain-vite5');
const VITE5_SPEC = [
  'vite@5.4.21',
  '@vitejs/plugin-react@4.7.0',
  'react@19.3.1',
  'react-dom@19.3.1',
  'typescript@5.9.3',
];

/** Installs the Vite 5.4.21 toolchain once per (spec, node, platform), like toolchain.ts does. */
function prepareVite5Toolchain(): string {
  const key = createHash('sha256')
    .update(JSON.stringify({ spec: VITE5_SPEC, node: process.versions.node.split('.')[0], platform: process.platform }))
    .digest('hex')
    .slice(0, 12);
  const dir = join(VITE5_CACHE, key);
  const modules = join(dir, 'node_modules');
  if (existsSync(join(modules, 'vite/package.json'))) return modules;
  mkdirSync(VITE5_CACHE, { recursive: true });
  const staging = `${dir}.staging-${process.pid}`;
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });
  writeFileSync(join(staging, 'package.json'), JSON.stringify({ name: 'pe-testids-toolchain-vite5', private: true }));
  const install = spawnSync('npm', ['install', '--no-audit', '--no-fund', '--loglevel=error', ...VITE5_SPEC], {
    cwd: staging,
    encoding: 'utf8',
    timeout: 300_000,
    shell: process.platform === 'win32',
    windowsHide: true,
  });
  if (install.status !== 0) {
    rmSync(staging, { recursive: true, force: true });
    throw new Error(`vite5 toolchain install failed (exit ${install.status}):\n${(install.stderr ?? '') + (install.stdout ?? '')}`);
  }
  try {
    renameSync(staging, dir);
  } catch {
    rmSync(staging, { recursive: true, force: true });
  }
  const link = join(modules, '@playwright-elements/testids');
  if (!existsSync(link)) {
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(PKG_ROOT, link, 'dir');
  }
  return modules;
}

/** A fixture copy bound to a specific toolchain's node_modules. */
function prepareFixtureWith(modules: string, name: string): FixtureApp {
  const source = join(FIXTURES, name);
  if (!existsSync(source)) throw new Error(`unknown fixture "${name}"`);
  const dir = mkdtempSync(join(tmpdir(), `pe-${basename(name)}-`));
  cpSync(source, dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: `pe-${name}`, private: true, type: 'module' }));
  cpSync(modules, join(dir, 'node_modules'), { recursive: true, dereference: false });
  materializePackageLink(dir);
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/**
 * Runs `vite build` with `build.write: false` in the fixture. The runner prints
 * BUILD_OK plus which emitted HTML asset (if any) carries the attribute, or
 * BUILD_FAIL with the plugin's message.
 */
const RUNNER = `
import { build } from 'vite';
const attr = /data-testid\\s*=/i;
try {
  const out = await build({ build: { write: false, outDir: 'dist-mem' }, logLevel: 'silent' });
  const outputs = Array.isArray(out) ? out : [out];
  let hit = 'no';
  for (const o of outputs) {
    for (const [name, chunk] of Object.entries(o.output)) {
      if (/\\.html?$/i.test(name) && typeof chunk.source === 'string' && attr.test(chunk.source)) hit = name;
    }
  }
  console.log('BUILD_OK attr=' + hit);
} catch (e) {
  console.log('BUILD_FAIL');
  console.log(String((e && e.message) || e));
  process.exit(1);
}
`;

const runInMemoryBuild = (dir: string): { status: number; output: string } => {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', RUNNER], { cwd: dir, encoding: 'utf8', timeout: 120_000 });
  return { status: result.status ?? -1, output: (result.stderr ?? '') + (result.stdout ?? '') + (result.error ? `\nspawn: ${result.error.message}` : '') };
};

const toolchains: [string, () => string][] = [
  ['vite 8.4.1', () => join(prepareToolchain(), 'node_modules')],
  ['vite 5.4.21', prepareVite5Toolchain],
];

test.describe('final HTML with build.write: false', () => {
  for (const [label, toolchain] of toolchains) {
    test(`a post-order transformIndexHtml injection is refused on ${label}`, async () => {
      test.setTimeout(300_000);
      const app = prepareFixtureWith(toolchain(), 'html-post-order-inmemory');
      try {
        scaffold(app.dir);
        generate(app.dir);
        const result = runInMemoryBuild(app.dir);
        expect(result.status, `build must fail:\n${result.output}`).toBe(1);
        expect(result.output).toContain('RETAINED_ATTRIBUTE');
        expect(result.output).toContain('index.html');
        // write: false — nothing reached the disk.
        expect(existsSync(join(app.dir, 'dist-mem'))).toBe(false);
      } finally {
        app.cleanup();
      }
    });

    test(`a clean multi-page build passes on ${label} and no emitted HTML carries the attribute`, async () => {
      test.setTimeout(300_000);
      const app = prepareFixtureWith(toolchain(), 'html-multi-page');
      try {
        scaffold(app.dir);
        generate(app.dir);
        const result = runInMemoryBuild(app.dir);
        expect(result.status, `build must succeed:\n${result.output}`).toBe(0);
        expect(result.output).toContain('BUILD_OK attr=no');
      } finally {
        app.cleanup();
      }
    });
  }
});

test.describe('fixture toolchain layout', () => {
  test('the package under test is a real copy under the fixture node_modules, not a symlink', () => {
    // Vite resolves a symlink to its real path; when that path has no
    // `node_modules` segment (Windows runner: repo on D:, temp dir on C:),
    // Vite 5's CommonJS plugin skips the CJS entry and rollup fails with
    // `"defineTestId" is not exported by .../lib/index.js`. A real copy keeps
    // the resolved id under node_modules on every OS.
    for (const [label, toolchain] of toolchains) {
      const app = prepareFixtureWith(toolchain(), 'html-multi-page');
      try {
        const link = join(app.dir, 'node_modules/@playwright-elements/testids');
        expect(lstatSync(link).isSymbolicLink(), `${label}: the package link must be materialized`).toBe(false);
        expect(existsSync(join(link, 'lib/index.js')), `${label}: the copy must contain the built entry`).toBe(true);
        expect(existsSync(join(link, 'package.json')), `${label}: the copy must contain the manifest`).toBe(true);
      } finally {
        app.cleanup();
      }
    }
  });
});
