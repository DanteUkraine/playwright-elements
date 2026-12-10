/**
 * The esbuild adapter, on a fixture with no React.
 *
 * `esbuild` itself is not a dependency of this package and the repository does
 * not install it, so the suite drives the adapter's own hooks — `onStart` and
 * `onLoad` — with the protocol esbuild documents. That proves the transform and
 * the diagnostics on a framework-free TSX module; it does not prove the binary
 * accepts the plugin object, which is a separate install decision (the PR body
 * lists it under "Unverified" with the command that settles it).
 */

import { test, expect } from '@playwright/test';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { testIdsPlugin, type EsbuildBuild, type EsbuildLoadResult } from '../lib/esbuild/index';

const FIXTURE = resolve(__dirname, 'fixtures/no-framework');

interface Harness {
  readonly dir: string;
  readonly start: () => Promise<void>;
  readonly load: (file: string) => Promise<EsbuildLoadResult | null>;
  readonly loaded: string[];
}

const dirs: string[] = [];

const harness = (): Harness => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-esbuild-'));
  dirs.push(dir);
  cpSync(FIXTURE, dir, { recursive: true });
  const loaded: string[] = [];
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
  };
  testIdsPlugin().setup(build);
  if (!startHook || !loadHook) throw new Error('the plugin did not register its hooks');
  return {
    dir,
    loaded,
    start: async () => {
      await startHook!();
    },
    load: async (file) => {
      loaded.push(file);
      return loadHook!({ path: file });
    },
  };
};

test.afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

test('the fixture has no framework installed', () => {
  expect(existsSync(join(FIXTURE, 'node_modules'))).toBe(false);
  expect(existsSync(join(FIXTURE, 'src', 'h.ts'))).toBe(true);
  const pkg = JSON.parse(readFileSync(resolve(__dirname, '..', 'package.json'), 'utf8')) as { dependencies?: Record<string, string> };
  expect(pkg.dependencies ?? {}).toEqual({});
});

test('a stripping build removes both stamps and leaves JSX for the bundler', async () => {
  const app = harness();
  await app.start();
  const result = await app.load(join(app.dir, 'src', 'view.tsx'));
  expect(result?.loader).toBe('tsx');
  expect(result?.contents).not.toContain('testIdProps');
  expect(result?.contents).not.toContain('pe1.');
  expect(result?.contents).not.toContain('stampProps');
  // The adapter rewrites the stamp, not the syntax: the element is still JSX.
  expect(result?.contents).toContain('<header>Board</header>');
});

test('PE_TESTIDS=on keeps the stamps and imports the runtime', async () => {
  const app = harness();
  process.env.PE_TESTIDS = 'on';
  try {
    await app.start();
    const result = await app.load(join(app.dir, 'src', 'view.tsx'));
    expect(result?.contents).toContain("import { stampProps as __peStampProps } from '@playwright-elements/testids/stamp';");
    expect(result?.contents).toContain("{...__peStampProps('board.header')}");
    expect(result?.contents).toContain("{...__peStampProps('watchlist.row', rowId)}");
  } finally {
    delete process.env.PE_TESTIDS;
  }
});

test('a duplicate path across two files fails onStart with both coordinates', async () => {
  const app = harness();
  writeFileSync(join(app.dir, 'src', 'second.tsx'), "import { h } from './h';\n\nexport const second = () => <footer {...testIdProps('board.header')}>x</footer>;\n");
  await expect(app.start()).rejects.toThrow(/DUPLICATE_PATH/);
  await expect(app.start()).rejects.toThrow(/view\.tsx:\d+:\d+/);
});

test('a hand-written DOM write fails onStart before any module loads', async () => {
  const app = harness();
  writeFileSync(join(app.dir, 'src', 'writer.ts'), "document.body.setAttribute('data-testid', 'board.header');\n");
  await expect(app.start()).rejects.toThrow(/RAW_ATTRIBUTE/);
  await expect(app.start()).rejects.toThrow(/writer\.ts:1:28/);
});

test('a module that imports the registry is refused with its coordinates', async () => {
  const app = harness();
  writeFileSync(join(app.dir, 'src', 'reads.ts'), "import { ids } from './testIds/registry.generated';\n\nexport const header = ids.board.header;\n");
  await app.start();
  await expect(app.load(join(app.dir, 'src', 'reads.ts'))).rejects.toThrow(/MACRO_REGISTRY_IMPORT/);
});

test('the forwarding helper is pinned to the lane, not left to process.env', async () => {
  const app = harness();
  writeFileSync(
    join(app.dir, 'src', 'panel.tsx'),
    "import { h } from './h';\nimport { omitTestIdAttribute } from '@playwright-elements/testids/strippable';\n\nexport const panel = (rest: Record<string, string>) => <section {...omitTestIdAttribute(rest)}>x</section>;\n",
  );
  await app.start();
  const stripping = await app.load(join(app.dir, 'src', 'panel.tsx'));
  expect(stripping?.contents).toContain('omitTestIdAttribute(rest, void 0, true)');
});
