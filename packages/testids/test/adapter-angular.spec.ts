/**
 * The Angular adapter, on a fixture with no framework.
 *
 * The adapter is the esbuild plugin re-exported with Angular-specific option
 * types, so the deep transform coverage lives in `adapter-esbuild.spec.ts`.
 * These tests verify the Angular surface: the plugin shape, option
 * forwarding, and that the plugin drives the shared transform correctly
 * through the esbuild hook protocol.
 */

import { test, expect } from '@playwright/test';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { testIdsPlugin } from '../lib/angular/index';
import type { AngularTestIdsOptions } from '../lib/angular/index';
import type { EsbuildBuild, EsbuildLoadResult, EsbuildPlugin } from '../lib/angular/index';

const FIXTURE = resolve(__dirname, 'fixtures/no-framework');

const dirs: string[] = [];

test.afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  delete process.env.PE_TESTIDS;
});

/** A fresh copy of the fixture in a temp directory. */
const fixtureDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-angular-'));
  dirs.push(dir);
  cpSync(FIXTURE, dir, { recursive: true });
  return dir;
};

// ---------------------------------------------------------------------------
// esbuild hook harness (same protocol as adapter-esbuild.spec.ts)
// ---------------------------------------------------------------------------

interface Harness {
  readonly dir: string;
  readonly start: () => Promise<void>;
  readonly load: (file: string) => Promise<EsbuildLoadResult | null>;
}

const harness = (options: AngularTestIdsOptions = {}, plugin: EsbuildPlugin = testIdsPlugin(options)): Harness => {
  const dir = fixtureDir();
  let startHook: (() => Promise<void> | void) | undefined;
  let loadHook: ((args: { path: string }) => Promise<EsbuildLoadResult | null> | EsbuildLoadResult | null) | undefined;

  const build: EsbuildBuild = {
    initialOptions: { absWorkingDir: dir },
    onStart: (callback) => {
      startHook = callback;
    },
    onLoad: (_options, callback) => {
      loadHook = callback;
    },
    onResolve: () => {},
  };
  plugin.setup(build);
  if (!startHook || !loadHook) throw new Error('the plugin did not register its hooks');

  return {
    dir,
    start: async () => {
      await startHook!();
    },
    load: async (file: string) => loadHook!({ path: file }),
  };
};

// ---------------------------------------------------------------------------
// Plugin shape
// ---------------------------------------------------------------------------

test('the plugin has the esbuild plugin shape', () => {
  const plugin = testIdsPlugin();
  expect(plugin.name).toBe('playwright-elements-testids');
  expect(typeof plugin.setup).toBe('function');
});

test('the plugin constructor throws on a malformed forward entry', () => {
  expect(() => testIdsPlugin({ forward: ['./src/link'] })).toThrow(/must name a module and one of its exports/);
});

// ---------------------------------------------------------------------------
// Option forwarding
// ---------------------------------------------------------------------------

test('default options produce a working plugin', async () => {
  const app = harness();
  await expect(app.start()).resolves.toBeUndefined();
});

test('the lane option is forwarded to the esbuild plugin', async () => {
  const stripApp = harness({ lane: 'strip' });
  await stripApp.start();
  const stripped = await stripApp.load(join(stripApp.dir, 'src', 'view.tsx'));
  expect(stripped?.contents).not.toContain('testIdProps');
  expect(stripped?.contents).not.toContain('stampProps');

  const keepApp = harness({ lane: 'keep' });
  await keepApp.start();
  const kept = await keepApp.load(join(keepApp.dir, 'src', 'view.tsx'));
  expect(kept?.contents).toContain('stampProps');
});

test('the registry option is forwarded to the esbuild plugin', async () => {
  const app = harness({ registry: 'src/gen/ids.ts' });
  await expect(app.start()).resolves.toBeUndefined();
});

test('the forward option is forwarded to the esbuild plugin', async () => {
  const app = harness({ forward: ['./src/link#Link'] });
  // The forward entry names a module that does not exist in the fixture;
  // the esbuild adapter reports UNRESOLVED_FORWARD at onStart.
  await expect(app.start()).rejects.toThrow(/UNRESOLVED_FORWARD/);
});

// ---------------------------------------------------------------------------
// Transform behaviour (delegated to the esbuild adapter)
// ---------------------------------------------------------------------------

test('a stripping build removes stamps from TSX modules', async () => {
  const app = harness({ lane: 'strip' });
  await app.start();
  const result = await app.load(join(app.dir, 'src', 'view.tsx'));
  expect(result?.contents).not.toContain('testIdProps');
  expect(result?.contents).not.toContain('pe1.');
  expect(result?.contents).toContain('<header>Board</header>');
});

test('a keeping build rewrites stamps to stampProps', async () => {
  const app = harness({ lane: 'keep' });
  await app.start();
  const result = await app.load(join(app.dir, 'src', 'view.tsx'));
  expect(result?.contents).toContain("import { stampProps as __peStampProps } from '@playwright-elements/testids/stamp';");
  expect(result?.contents).toContain("{...__peStampProps('board.header')}");
});

test('PE_TESTIDS=on keeps stamps with default options', async () => {
  process.env.PE_TESTIDS = 'on';
  const app = harness();
  await app.start();
  const result = await app.load(join(app.dir, 'src', 'view.tsx'));
  expect(result?.contents).toContain('stampProps');
});

test('PE_TESTIDS=off strips stamps with default options', async () => {
  process.env.PE_TESTIDS = 'off';
  const app = harness();
  await app.start();
  const result = await app.load(join(app.dir, 'src', 'view.tsx'));
  expect(result?.contents).not.toContain('testIdProps');
  expect(result?.contents).not.toContain('stampProps');
});

test('the lane option wins over PE_TESTIDS', async () => {
  process.env.PE_TESTIDS = 'on';
  const app = harness({ lane: 'strip' });
  await app.start();
  const result = await app.load(join(app.dir, 'src', 'view.tsx'));
  expect(result?.contents).not.toContain('stampProps');
});

test('duplicate paths fail at onStart', async () => {
  const app = harness();
  writeFileSync(
    join(app.dir, 'src', 'second.tsx'),
    "import { h } from './h';\n\nexport const second = () => <footer {...testIdProps('board.header')}>x</footer>;\n",
  );
  await expect(app.start()).rejects.toThrow(/DUPLICATE_PATH/);
});

test('a hand-written DOM write fails at onStart', async () => {
  const app = harness();
  writeFileSync(join(app.dir, 'src', 'writer.ts'), "document.body.setAttribute('data-testid', 'board.header');\n");
  await expect(app.start()).rejects.toThrow(/RAW_ATTRIBUTE/);
});

test('a module saved with a byte-order mark is read correctly', async () => {
  const app = harness({ lane: 'strip' });
  const view = join(app.dir, 'src', 'view.tsx');
  writeFileSync(view, `\uFEFF${readFileSync(view, 'utf8')}`);
  await app.start();
  const result = await app.load(view);
  expect(result?.contents).not.toContain('testIdProps');
  expect(result?.contents).toContain('<header>Board</header>');
});
