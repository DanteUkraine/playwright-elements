/**
 * The Rsbuild adapter, on a fixture with no framework.
 *
 * The suite drives the plugin's `setup` with a mock Rsbuild API — the same
 * protocol Rsbuild documents — capturing the `api.transform` descriptors and
 * the `api.onBeforeBuild` hook, then invokes them the way Rsbuild would.
 */

import { test, expect } from '@playwright/test';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathKey } from '../src/vite/paths';
import { pluginTestIds } from '../lib/rsbuild/index';
import type { RsbuildPluginApi, RsbuildTransformContext } from '../lib/rsbuild/index';
import type { RsbuildTestIdsOptions } from '../lib/rsbuild/index';

const FIXTURE = resolve(__dirname, 'fixtures/no-framework');
const PKG_ROOT = resolve(__dirname, '..');

const dirs: string[] = [];

test.afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  delete process.env.PE_TESTIDS;
});

/** A fresh copy of the fixture in a temp directory. */
const fixtureDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-rsbuild-'));
  dirs.push(dir);
  cpSync(FIXTURE, dir, { recursive: true });
  return dir;
};

// ---------------------------------------------------------------------------
// Rsbuild API mock
// ---------------------------------------------------------------------------

interface TransformDescriptor {
  readonly test: RegExp;
  readonly enforce?: 'pre' | 'post';
  readonly transform: (content: string, context: RsbuildTransformContext) => Promise<{ code: string; map?: unknown } | undefined>;
}

interface RsbuildHarness {
  readonly dir: string;
  readonly transforms: TransformDescriptor[];
  readonly runBeforeBuild: () => Promise<void>;
  /** Invokes every transform whose `test` matches the file, in registration order. */
  readonly transformFile: (file: string) => Promise<string>;
}

const rsbuildHarness = (options: RsbuildTestIdsOptions = {}, action: 'dev' | 'build' = 'build'): RsbuildHarness => {
  const dir = fixtureDir();
  const transforms: TransformDescriptor[] = [];
  const beforeBuildCallbacks: (() => Promise<void> | void)[] = [];

  const api: RsbuildPluginApi = {
    context: { action, rootPath: dir },
    transform: (descriptor) => {
      transforms.push(descriptor);
    },
    modifyRspackConfig: () => {},
    onBeforeBuild: (fn) => {
      beforeBuildCallbacks.push(fn);
    },
  };

  const plugin = pluginTestIds(options);
  plugin.setup(api);

  return {
    dir,
    transforms,
    runBeforeBuild: async () => {
      for (const cb of beforeBuildCallbacks) await cb();
    },
    transformFile: async (file: string): Promise<string> => {
      const code = readFileSync(file, 'utf8');
      let current = code;
      for (const descriptor of transforms) {
        if (!descriptor.test.test(file)) continue;
        const result = await descriptor.transform(current, { resourcePath: file });
        if (result) current = result.code;
      }
      return current;
    },
  };
};

// ---------------------------------------------------------------------------
// Plugin shape
// ---------------------------------------------------------------------------

test('the plugin has the Rsbuild plugin shape', () => {
  const plugin = pluginTestIds();
  expect(plugin.name).toBe('playwright-elements-testids');
  expect(typeof plugin.setup).toBe('function');
});

test('the plugin constructor throws on a malformed forward entry', () => {
  expect(() => pluginTestIds({ forward: ['./src/link'] })).toThrow(/must name a module and one of its exports/);
});

test('the plugin registers two transforms: flag swap and module transform', () => {
  const app = rsbuildHarness();
  expect(app.transforms).toHaveLength(2);
  expect(app.transforms[0].enforce).toBe('pre');
  expect(app.transforms[1].enforce).toBe('pre');
});

// ---------------------------------------------------------------------------
// Pass-through
// ---------------------------------------------------------------------------

test('node_modules modules pass through untouched', async () => {
  const app = rsbuildHarness();
  const file = join(app.dir, 'node_modules', 'some-package', 'index.js');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, 'export const x = 1;\n');
  expect(await app.transformFile(file)).toBe('export const x = 1;\n');
});

test('.d.ts files pass through untouched', async () => {
  const app = rsbuildHarness();
  const file = join(app.dir, 'src', 'types.d.ts');
  writeFileSync(file, 'export type X = string;\n');
  expect(await app.transformFile(file)).toBe('export type X = string;\n');
});

test('non-script files pass through untouched', async () => {
  const app = rsbuildHarness();
  const file = join(app.dir, 'src', 'styles.css');
  writeFileSync(file, 'body { color: red; }\n');
  expect(await app.transformFile(file)).toBe('body { color: red; }\n');
});

test('a module with no stamps passes through unchanged', async () => {
  const app = rsbuildHarness();
  const file = join(app.dir, 'src', 'plain.ts');
  writeFileSync(file, 'export const x = 1;\n');
  expect(await app.transformFile(file)).toBe('export const x = 1;\n');
});

// ---------------------------------------------------------------------------
// Stamp transform
// ---------------------------------------------------------------------------

test('a stripping build (build action) removes stamps from TSX modules', async () => {
  const app = rsbuildHarness({}, 'build');
  const content = await app.transformFile(join(app.dir, 'src', 'view.tsx'));
  expect(content).not.toContain('testIdProps');
  expect(content).not.toContain('pe1.');
  expect(content).not.toContain('stampProps');
  expect(content).toContain('<header>Board</header>');
});

test('a keeping build (dev action) rewrites stamps to stampProps', async () => {
  const app = rsbuildHarness({}, 'dev');
  const content = await app.transformFile(join(app.dir, 'src', 'view.tsx'));
  expect(content).toContain("import { stampProps as __peStampProps } from '@playwright-elements/testids/stamp';");
  expect(content).toContain("{...__peStampProps('board.header')}");
  expect(content).toContain("{...__peStampProps('watchlist.row', rowId)}");
});

test('PE_TESTIDS=on keeps stamps even in build action', async () => {
  process.env.PE_TESTIDS = 'on';
  const app = rsbuildHarness({}, 'build');
  const content = await app.transformFile(join(app.dir, 'src', 'view.tsx'));
  expect(content).toContain('stampProps');
});

test('PE_TESTIDS=off strips stamps even in dev action', async () => {
  process.env.PE_TESTIDS = 'off';
  const app = rsbuildHarness({}, 'dev');
  const content = await app.transformFile(join(app.dir, 'src', 'view.tsx'));
  expect(content).not.toContain('testIdProps');
  expect(content).not.toContain('stampProps');
});

test('the lane option wins over PE_TESTIDS in both directions', async () => {
  process.env.PE_TESTIDS = 'on';
  const stripApp = rsbuildHarness({ lane: 'strip' }, 'dev');
  const stripped = await stripApp.transformFile(join(stripApp.dir, 'src', 'view.tsx'));
  expect(stripped).not.toContain('stampProps');

  process.env.PE_TESTIDS = 'off';
  const keepApp = rsbuildHarness({ lane: 'keep' }, 'build');
  const kept = await keepApp.transformFile(join(keepApp.dir, 'src', 'view.tsx'));
  expect(kept).toContain('stampProps');
});

test('a module saved with a byte-order mark is read correctly', async () => {
  const app = rsbuildHarness({}, 'build');
  const view = join(app.dir, 'src', 'view.tsx');
  writeFileSync(view, `\uFEFF${readFileSync(view, 'utf8')}`);
  const content = await app.transformFile(view);
  expect(content).not.toContain('testIdProps');
  expect(content).toContain('<header>Board</header>');
});

// ---------------------------------------------------------------------------
// Lane flag swap
// ---------------------------------------------------------------------------

test('the flag module is swapped for the strip variant in build action', async () => {
  const app = rsbuildHarness({}, 'build');
  const flagFile = resolve(PKG_ROOT, 'lib', 'flag.js');
  const content = await app.transformFile(flagFile);
  expect(content).toBe(readFileSync(resolve(PKG_ROOT, 'lib', 'flag.strip.js'), 'utf8'));
});

test('the flag module is swapped for the keep variant in dev action', async () => {
  const app = rsbuildHarness({}, 'dev');
  const flagFile = resolve(PKG_ROOT, 'lib', 'flag.js');
  const content = await app.transformFile(flagFile);
  expect(content).toBe(readFileSync(resolve(PKG_ROOT, 'lib', 'flag.keep.js'), 'utf8'));
});

test('another package\'s flag.js is not swapped', async () => {
  const app = rsbuildHarness({}, 'build');
  const file = join(app.dir, 'node_modules', 'other-package', 'lib', 'flag.js');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, 'export const OTHER = true;\n');
  expect(await app.transformFile(file)).toBe('export const OTHER = true;\n');
});

// ---------------------------------------------------------------------------
// Registry refusal
// ---------------------------------------------------------------------------

test('a module that imports the generated registry is refused', async () => {
  const app = rsbuildHarness({}, 'build');
  const registryDir = join(app.dir, 'src', 'testIds');
  mkdirSync(registryDir, { recursive: true });
  writeFileSync(join(registryDir, 'registry.generated.ts'), 'export const ids = {};\n');
  const reader = join(app.dir, 'src', 'reads.ts');
  writeFileSync(reader, "import { ids } from './testIds/registry.generated';\nexport const read = ids;\n");
  await expect(app.transformFile(reader)).rejects.toThrow(/MACRO_REGISTRY_IMPORT/);
});

test('an import type of the generated registry is refused', async () => {
  const app = rsbuildHarness({}, 'build');
  const registryDir = join(app.dir, 'src', 'testIds');
  mkdirSync(registryDir, { recursive: true });
  writeFileSync(join(registryDir, 'registry.generated.ts'), 'export const ids = {};\n');
  const reader = join(app.dir, 'src', 'types.ts');
  writeFileSync(reader, "import type { ids } from './testIds/registry.generated';\nexport type Ids = typeof ids;\n");
  await expect(app.transformFile(reader)).rejects.toThrow(/MACRO_REGISTRY_IMPORT/);
});

// ---------------------------------------------------------------------------
// omitTestIdAttribute pinning
// ---------------------------------------------------------------------------

test('omitTestIdAttribute is pinned to the strip lane', async () => {
  const app = rsbuildHarness({}, 'build');
  const file = join(app.dir, 'src', 'panel.tsx');
  writeFileSync(
    file,
    "import { h } from './h';\nimport { omitTestIdAttribute } from '@playwright-elements/testids/strippable';\n\nexport const panel = (rest: Record<string, string>) => <section {...omitTestIdAttribute(rest)}>x</section>;\n",
  );
  const content = await app.transformFile(file);
  expect(content).toContain('omitTestIdAttribute(rest, void 0, true)');
});

test('omitTestIdAttribute is pinned to the keep lane', async () => {
  const app = rsbuildHarness({}, 'dev');
  const file = join(app.dir, 'src', 'panel.tsx');
  writeFileSync(
    file,
    "import { h } from './h';\nimport { omitTestIdAttribute } from '@playwright-elements/testids/strippable';\n\nexport const panel = (rest: Record<string, string>) => <section {...omitTestIdAttribute(rest)}>x</section>;\n",
  );
  const content = await app.transformFile(file);
  expect(content).toContain('omitTestIdAttribute(rest, void 0, false)');
});

test('a script module that calls the helper is rewritten, not passed through', async () => {
  // A `.ts` module has no JSX, so it takes the script path rather than the macro
  // one. The helper still has to be pinned: a non-JSX view that builds props is
  // the shape that shipped the attribute when only the JSX path was rewritten.
  const app = rsbuildHarness({}, 'build');
  const file = join(app.dir, 'src', 'panel.ts');
  writeFileSync(
    file,
    "import { h } from './h';\nimport { omitTestIdAttribute } from '@playwright-elements/testids/strippable';\n\nexport const panel = (rest: Record<string, string>) => h('section', omitTestIdAttribute(rest));\n",
  );
  const content = await app.transformFile(file);
  expect(content).toContain('omitTestIdAttribute(rest, void 0, true)');
});

// ---------------------------------------------------------------------------
// Analysis — onBeforeBuild and caching
// ---------------------------------------------------------------------------

test('onBeforeBuild runs the analysis and fails on duplicate paths', async () => {
  const app = rsbuildHarness({}, 'build');
  writeFileSync(
    join(app.dir, 'src', 'second.tsx'),
    "import { h } from './h';\n\nexport const second = () => <footer {...testIdProps('board.header')}>x</footer>;\n",
  );
  await expect(app.runBeforeBuild()).rejects.toThrow(/DUPLICATE_PATH/);
});

test('onBeforeBuild fails on a hand-written DOM write', async () => {
  const app = rsbuildHarness({}, 'build');
  writeFileSync(join(app.dir, 'src', 'writer.ts'), "document.body.setAttribute('data-testid', 'board.header');\n");
  await expect(app.runBeforeBuild()).rejects.toThrow(/RAW_ATTRIBUTE/);
});

test('onBeforeBuild fails on an unresolvable forward entry', async () => {
  const app = rsbuildHarness({ forward: ['./src/lnik#Link'] }, 'build');
  await expect(app.runBeforeBuild()).rejects.toThrow(/UNRESOLVED_FORWARD/);
});

test('onBeforeBuild succeeds on a clean project', async () => {
  const app = rsbuildHarness({}, 'build');
  await expect(app.runBeforeBuild()).resolves.toBeUndefined();
});

test('the analysis is cached: a second build with the same options does not re-analyse', async () => {
  const app = rsbuildHarness({}, 'build');
  await app.runBeforeBuild();
  // A duplicate path written after the analysis is not caught by a second
  // runBeforeBuild: the analysis is cached, as the webpack loader caches.
  writeFileSync(
    join(app.dir, 'src', 'second.tsx'),
    "import { h } from './h';\n\nexport const second = () => <footer {...testIdProps('board.header')}>x</footer>;\n",
  );
  await expect(app.runBeforeBuild()).resolves.toBeUndefined();
});

test('the transform runs its own analysis when onBeforeBuild was not called', async () => {
  const app = rsbuildHarness({}, 'build');
  // No runBeforeBuild — the transform triggers the analysis lazily.
  const content = await app.transformFile(join(app.dir, 'src', 'view.tsx'));
  expect(content).not.toContain('testIdProps');
});

test('the transform analysis catches duplicate paths on first transform', async () => {
  const app = rsbuildHarness({}, 'build');
  writeFileSync(
    join(app.dir, 'src', 'second.tsx'),
    "import { h } from './h';\n\nexport const second = () => <footer {...testIdProps('board.header')}>x</footer>;\n",
  );
  await expect(app.transformFile(join(app.dir, 'src', 'view.tsx'))).rejects.toThrow(/DUPLICATE_PATH/);
});
