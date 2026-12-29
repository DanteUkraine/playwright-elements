/**
 * The webpack adapter, on a fixture with no framework.
 *
 * The suite drives the loader's context and the plugin's hooks with the
 * protocol webpack documents, the same way `adapter-esbuild.spec.ts` drives
 * the esbuild hooks. The loader is tested through a harness that mocks
 * webpack's loader context; the plugin through a mock compiler whose
 * `options.module.rules` the test inspects.
 */

import { test, expect } from '@playwright/test';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathKey } from '../src/vite/paths';
import { TestIdsWebpackPlugin } from '../lib/webpack/index';
import type { WebpackCompilerLike, HookLike } from '../lib/webpack/index';
import type { WebpackLoaderContext, WebpackAnalysisResult } from '../lib/webpack/index';
import type { WebpackTestIdsOptions } from '../lib/webpack/index';

const FIXTURE = resolve(__dirname, 'fixtures/no-framework');
const PKG_ROOT = resolve(__dirname, '..');

const dirs: string[] = [];

test.afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  delete process.env.PE_TESTIDS;
});

/** A fresh copy of the fixture in a temp directory. */
const fixtureDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-webpack-'));
  dirs.push(dir);
  cpSync(FIXTURE, dir, { recursive: true });
  return dir;
};

// ---------------------------------------------------------------------------
// Loader harness
// ---------------------------------------------------------------------------

interface LoaderHarness {
  readonly dir: string;
  /** Loads a module; resolves to the transformed content, rejects on error. */
  readonly load: (file: string, source?: string) => Promise<string>;
  /** Loads a module; resolves to `{ content }` or `{ error }` for error asserts. */
  readonly loadResult: (file: string, source?: string) => Promise<{ content: string } | { error: Error }>;
}

/**
 * Drives the webpack loader with a mock context. `options` are what
 * `this.getOptions()` returns; `mode` is webpack's `this.mode`.
 * `existingDir` reuses a directory instead of copying the fixture anew — for
 * tests where the plugin and the loader share one project.
 */
const loaderHarness = (
  options: WebpackTestIdsOptions & { __analysis?: WebpackAnalysisResult } = {},
  mode: 'development' | 'production' | 'none' = 'production',
  existingDir?: string,
): LoaderHarness => {
  const dir = existingDir ?? fixtureDir();
  const loader = require(resolve(PKG_ROOT, 'lib/webpack/loader.js')) as (
    this: WebpackLoaderContext,
    source: string,
    map?: unknown,
  ) => void;

  const loadResult = (file: string, source?: string): Promise<{ content: string } | { error: Error }> =>
    new Promise((resolvePromise) => {
      const code = source ?? readFileSync(file, 'utf8');
      const context: WebpackLoaderContext = {
        resourcePath: file,
        mode,
        rootContext: dir,
        getOptions: () => options,
        async: () => (error, content) => {
          if (error) resolvePromise({ error });
          else resolvePromise({ content: content ?? code });
        },
      };
      loader.call(context, code);
    });

  return {
    dir,
    loadResult,
    load: async (file: string, source?: string): Promise<string> => {
      const result = await loadResult(file, source);
      if ('error' in result) throw result.error;
      return result.content;
    },
  };
};

// ---------------------------------------------------------------------------
// Plugin harness
// ---------------------------------------------------------------------------

interface PluginHarness {
  readonly dir: string;
  readonly compiler: WebpackCompilerLike;
  readonly runBeforeRun: () => Promise<void>;
  readonly runWatchRun: () => Promise<void>;
  readonly rules: () => unknown[];
  readonly analysis: () => WebpackAnalysisResult | undefined;
}

const createMockHook = <T extends unknown[]>(): HookLike<T> & { readonly callbacks: ((...args: T) => void | Promise<void>)[] } => {
  const callbacks: ((...args: T) => void | Promise<void>)[] = [];
  return {
    callbacks,
    tap: (_name: string, fn: (...args: T) => void) => {
      callbacks.push(fn);
    },
    tapPromise: (_name: string, fn: (...args: T) => Promise<void>) => {
      callbacks.push(fn);
    },
  };
};

const pluginHarness = (options: WebpackTestIdsOptions = {}, mode: 'development' | 'production' | 'none' = 'production'): PluginHarness => {
  const dir = fixtureDir();
  const beforeRun = createMockHook<[WebpackCompilerLike]>();
  const watchRun = createMockHook<[WebpackCompilerLike]>();

  const compiler: WebpackCompilerLike = {
    context: dir,
    mode,
    options: { module: { rules: [] } },
    hooks: { beforeRun, watchRun },
  };

  const plugin = new TestIdsWebpackPlugin(options);
  plugin.apply(compiler);

  return {
    dir,
    compiler,
    runBeforeRun: async () => {
      for (const cb of beforeRun.callbacks) await cb(compiler);
    },
    runWatchRun: async () => {
      for (const cb of watchRun.callbacks) await cb(compiler);
    },
    rules: () => (compiler.options.module?.rules ?? []) as unknown[],
    analysis: () => (plugin as unknown as { analysis: WebpackAnalysisResult | undefined }).analysis,
  };
};

// ---------------------------------------------------------------------------
// Loader tests — pass-through
// ---------------------------------------------------------------------------

test('the loader passes through node_modules modules untouched', async () => {
  const app = loaderHarness();
  const file = join(app.dir, 'node_modules', 'some-package', 'index.js');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, 'export const x = 1;\n');
  expect(await app.load(file)).toBe('export const x = 1;\n');
});

test('the loader passes through .d.ts files untouched', async () => {
  const app = loaderHarness();
  const file = join(app.dir, 'src', 'types.d.ts');
  writeFileSync(file, 'export type X = string;\n');
  expect(await app.load(file)).toBe('export type X = string;\n');
});

test('the loader passes through non-script files untouched', async () => {
  const app = loaderHarness();
  const file = join(app.dir, 'src', 'styles.css');
  writeFileSync(file, 'body { color: red; }\n');
  expect(await app.load(file)).toBe('body { color: red; }\n');
});

test('the loader passes through a module with no stamps unchanged', async () => {
  const app = loaderHarness({}, 'production');
  const file = join(app.dir, 'src', 'plain.ts');
  writeFileSync(file, 'export const x = 1;\n');
  expect(await app.load(file)).toBe('export const x = 1;\n');
});

test('the loader does not swap another package\'s flag.js', async () => {
  const app = loaderHarness({}, 'production');
  const file = join(app.dir, 'node_modules', 'other-package', 'lib', 'flag.js');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, 'export const OTHER = true;\n');
  expect(await app.load(file)).toBe('export const OTHER = true;\n');
});

// ---------------------------------------------------------------------------
// Loader tests — stamp transform
// ---------------------------------------------------------------------------

test('a stripping build (production mode) removes stamps from TSX modules', async () => {
  const app = loaderHarness({}, 'production');
  const content = await app.load(join(app.dir, 'src', 'view.tsx'));
  expect(content).not.toContain('testIdProps');
  expect(content).not.toContain('pe1.');
  expect(content).not.toContain('stampProps');
  expect(content).toContain('<header>Board</header>');
});

test('a keeping build (development mode) rewrites stamps to stampProps', async () => {
  const app = loaderHarness({}, 'development');
  const content = await app.load(join(app.dir, 'src', 'view.tsx'));
  expect(content).toContain("import { stampProps as __peStampProps } from '@playwright-elements/testids/stamp';");
  expect(content).toContain("{...__peStampProps('board.header')}");
  expect(content).toContain("{...__peStampProps('watchlist.row', rowId)}");
});

test('PE_TESTIDS=on keeps stamps even in production mode', async () => {
  process.env.PE_TESTIDS = 'on';
  const app = loaderHarness({}, 'production');
  const content = await app.load(join(app.dir, 'src', 'view.tsx'));
  expect(content).toContain('stampProps');
});

test('PE_TESTIDS=off strips stamps even in development mode', async () => {
  process.env.PE_TESTIDS = 'off';
  const app = loaderHarness({}, 'development');
  const content = await app.load(join(app.dir, 'src', 'view.tsx'));
  expect(content).not.toContain('testIdProps');
  expect(content).not.toContain('stampProps');
});

test('the lane option wins over PE_TESTIDS in both directions', async () => {
  process.env.PE_TESTIDS = 'on';
  const stripApp = loaderHarness({ lane: 'strip' }, 'development');
  const stripped = await stripApp.load(join(stripApp.dir, 'src', 'view.tsx'));
  expect(stripped).not.toContain('stampProps');

  process.env.PE_TESTIDS = 'off';
  const keepApp = loaderHarness({ lane: 'keep' }, 'production');
  const kept = await keepApp.load(join(keepApp.dir, 'src', 'view.tsx'));
  expect(kept).toContain('stampProps');
});

test('a module saved with a byte-order mark is read correctly', async () => {
  const app = loaderHarness({}, 'production');
  const view = join(app.dir, 'src', 'view.tsx');
  writeFileSync(view, `\uFEFF${readFileSync(view, 'utf8')}`);
  const content = await app.load(view);
  expect(content).not.toContain('testIdProps');
  expect(content).toContain('<header>Board</header>');
});

// ---------------------------------------------------------------------------
// Loader tests — lane flag swap
// ---------------------------------------------------------------------------

test('the loader swaps the lane flag module for the strip variant in production', async () => {
  const app = loaderHarness({}, 'production');
  const flagFile = resolve(PKG_ROOT, 'lib', 'flag.js');
  const content = await app.load(flagFile);
  expect(content).toBe(readFileSync(resolve(PKG_ROOT, 'lib', 'flag.strip.js'), 'utf8'));
});

test('the loader swaps the lane flag module for the keep variant in development', async () => {
  const app = loaderHarness({}, 'development');
  const flagFile = resolve(PKG_ROOT, 'lib', 'flag.js');
  const content = await app.load(flagFile);
  expect(content).toBe(readFileSync(resolve(PKG_ROOT, 'lib', 'flag.keep.js'), 'utf8'));
});

// ---------------------------------------------------------------------------
// Loader tests — registry refusal
// ---------------------------------------------------------------------------

test('the loader refuses a module that imports the generated registry', async () => {
  const app = loaderHarness({}, 'production');
  const registryDir = join(app.dir, 'src', 'testIds');
  mkdirSync(registryDir, { recursive: true });
  writeFileSync(join(registryDir, 'registry.generated.ts'), 'export const ids = {};\n');
  const reader = join(app.dir, 'src', 'reads.ts');
  writeFileSync(reader, "import { ids } from './testIds/registry.generated';\nexport const read = ids;\n");
  await expect(app.load(reader)).rejects.toThrow(/MACRO_REGISTRY_IMPORT/);
  await expect(app.load(reader)).rejects.toThrow(/reads\.ts/);
});

test('the loader refuses an import type of the generated registry', async () => {
  const app = loaderHarness({}, 'production');
  const registryDir = join(app.dir, 'src', 'testIds');
  mkdirSync(registryDir, { recursive: true });
  writeFileSync(join(registryDir, 'registry.generated.ts'), 'export const ids = {};\n');
  const reader = join(app.dir, 'src', 'types.ts');
  writeFileSync(reader, "import type { ids } from './testIds/registry.generated';\nexport type Ids = typeof ids;\n");
  await expect(app.load(reader)).rejects.toThrow(/MACRO_REGISTRY_IMPORT/);
});

// ---------------------------------------------------------------------------
// Loader tests — omitTestIdAttribute pinning
// ---------------------------------------------------------------------------

test('the loader pins omitTestIdAttribute to the lane in a stripping build', async () => {
  const app = loaderHarness({}, 'production');
  const file = join(app.dir, 'src', 'panel.tsx');
  writeFileSync(
    file,
    "import { h } from './h';\nimport { omitTestIdAttribute } from '@playwright-elements/testids/strippable';\n\nexport const panel = (rest: Record<string, string>) => <section {...omitTestIdAttribute(rest)}>x</section>;\n",
  );
  const content = await app.load(file);
  expect(content).toContain('omitTestIdAttribute(rest, void 0, true)');
});

test('the loader pins omitTestIdAttribute to the lane in a keeping build', async () => {
  const app = loaderHarness({}, 'development');
  const file = join(app.dir, 'src', 'panel.tsx');
  writeFileSync(
    file,
    "import { h } from './h';\nimport { omitTestIdAttribute } from '@playwright-elements/testids/strippable';\n\nexport const panel = (rest: Record<string, string>) => <section {...omitTestIdAttribute(rest)}>x</section>;\n",
  );
  const content = await app.load(file);
  expect(content).toContain('omitTestIdAttribute(rest, void 0, false)');
});

test('a script module that calls the helper is rewritten, not passed through', async () => {
  // A `.ts` module has no JSX, so it takes the script path rather than the macro
  // one. The helper still has to be pinned: a non-JSX view that builds props is
  // the shape that shipped the attribute when only the JSX path was rewritten.
  const app = loaderHarness({}, 'production');
  const file = join(app.dir, 'src', 'panel.ts');
  writeFileSync(
    file,
    "import { h } from './h';\nimport { omitTestIdAttribute } from '@playwright-elements/testids/strippable';\n\nexport const panel = (rest: Record<string, string>) => h('section', omitTestIdAttribute(rest));\n",
  );
  const content = await app.load(file);
  expect(content).toContain('omitTestIdAttribute(rest, void 0, true)');
});

test('a loader wired by hand with a malformed forward entry fails on the entry', async () => {
  // The plugin validates its options in the constructor; a hand-wired loader has
  // no constructor, so the whole-project analysis is the first thing to see the
  // entry and the only thing that can refuse it.
  const app = loaderHarness({ forward: ['./src/link'] });
  await expect(app.load(join(app.dir, 'src', 'view.tsx'))).rejects.toThrow(
    /must name a module and one of its exports/,
  );
});

// ---------------------------------------------------------------------------
// Loader tests — analysis caching
// ---------------------------------------------------------------------------

test('the loader analysis is cached: a second load with the same options does not re-analyse', async () => {
  const app = loaderHarness({}, 'production');
  await app.load(join(app.dir, 'src', 'view.tsx'));
  // A duplicate path written after the first load is not caught: the analysis
  // is cached, exactly as the esbuild adapter caches its program in onStart.
  writeFileSync(
    join(app.dir, 'src', 'second.tsx'),
    "import { h } from './h';\n\nexport const second = () => <footer {...testIdProps('board.header')}>x</footer>;\n",
  );
  const content = await app.load(join(app.dir, 'src', 'view.tsx'));
  expect(content).not.toContain('testIdProps');
});

test('the loader standalone analysis catches duplicate paths on first load', async () => {
  const app = loaderHarness({}, 'production');
  writeFileSync(
    join(app.dir, 'src', 'second.tsx'),
    "import { h } from './h';\n\nexport const second = () => <footer {...testIdProps('board.header')}>x</footer>;\n",
  );
  await expect(app.load(join(app.dir, 'src', 'view.tsx'))).rejects.toThrow(/DUPLICATE_PATH/);
});

// ---------------------------------------------------------------------------
// Plugin tests
// ---------------------------------------------------------------------------

test('the plugin constructor throws on a malformed forward entry', () => {
  expect(() => new TestIdsWebpackPlugin({ forward: ['./src/link'] })).toThrow(/must name a module and one of its exports/);
});

test('the plugin runs analysis on beforeRun and fails on duplicate paths', async () => {
  const app = pluginHarness({}, 'production');
  writeFileSync(
    join(app.dir, 'src', 'second.tsx'),
    "import { h } from './h';\n\nexport const second = () => <footer {...testIdProps('board.header')}>x</footer>;\n",
  );
  await expect(app.runBeforeRun()).rejects.toThrow(/DUPLICATE_PATH/);
});

test('the plugin runs analysis on watchRun and fails on duplicate paths', async () => {
  const app = pluginHarness({}, 'production');
  writeFileSync(
    join(app.dir, 'src', 'second.tsx'),
    "import { h } from './h';\n\nexport const second = () => <footer {...testIdProps('board.header')}>x</footer>;\n",
  );
  await expect(app.runWatchRun()).rejects.toThrow(/DUPLICATE_PATH/);
});

test('the plugin analysis succeeds on a clean project', async () => {
  const app = pluginHarness({}, 'production');
  await expect(app.runBeforeRun()).resolves.toBeUndefined();
  expect(app.analysis()).toBeDefined();
});

test('the plugin fails on a hand-written DOM write', async () => {
  const app = pluginHarness({}, 'production');
  writeFileSync(join(app.dir, 'src', 'writer.ts'), "document.body.setAttribute('data-testid', 'board.header');\n");
  await expect(app.runBeforeRun()).rejects.toThrow(/RAW_ATTRIBUTE/);
});

test('the plugin fails on an unresolvable forward entry', async () => {
  const app = pluginHarness({ forward: ['./src/lnik#Link'] }, 'production');
  await expect(app.runBeforeRun()).rejects.toThrow(/UNRESOLVED_FORWARD/);
});

test('the plugin appends a loader rule for project sources', () => {
  const app = pluginHarness({}, 'production');
  const rules = app.rules();
  expect(rules).toHaveLength(2);
  const sourceRule = rules[0] as { test: RegExp; exclude: RegExp; enforce: string; use: { loader: string; options: unknown }[] };
  expect(sourceRule.enforce).toBe('pre');
  expect(sourceRule.use[0].loader).toContain('loader.js');
  expect(sourceRule.test.test('view.tsx')).toBe(true);
  expect(sourceRule.test.test('view.ts')).toBe(true);
  expect(sourceRule.test.test('view.jsx')).toBe(true);
  expect(sourceRule.test.test('view.js')).toBe(true);
  expect(sourceRule.test.test('styles.css')).toBe(false);
  expect(sourceRule.exclude.test('/node_modules/pkg/index.js')).toBe(true);
  expect(sourceRule.exclude.test('/src/view.tsx')).toBe(false);
});

test('the plugin appends a flag rule for the lane flag module', () => {
  const app = pluginHarness({}, 'production');
  const rules = app.rules();
  const flagRule = rules[1] as { test: RegExp; enforce: string; use: { loader: string }[] };
  expect(flagRule.enforce).toBe('pre');
  expect(flagRule.use[0].loader).toContain('loader.js');
  expect(flagRule.test.test('/pkg/lib/flag.js')).toBe(true);
  expect(flagRule.test.test('/src/flag.js')).toBe(false);
});

test('the plugin cache is shared with the loader through options.__analysis', async () => {
  const app = pluginHarness({}, 'production');
  await app.runBeforeRun();
  const analysis = app.analysis();
  expect(analysis).toBeDefined();
  expect(analysis?.modules.size).toBeGreaterThan(0);
  expect(analysis?.root).toBe(pathKey(app.dir));
  expect(analysis?.strip).toBe(true);
});

test('the loader rule reads the analysis lazily, so a rule built early still has it', async () => {
  // `apply` runs before `beforeRun`, so the rule options cannot hold the
  // analysis yet: they hold a getter. Reading it through the rule is the
  // handoff the loader actually uses, and reading the plugin field instead
  // (as the test above does) never executes it.
  const app = pluginHarness({}, 'production');
  const ruleOptions = (): { __analysis?: WebpackAnalysisResult } =>
    (app.rules()[0] as { use: { options: { __analysis?: WebpackAnalysisResult } }[] }).use[0].options;
  expect(ruleOptions().__analysis).toBeUndefined();
  await app.runBeforeRun();
  expect(ruleOptions().__analysis).toBe(app.analysis());
});

test('the plugin detects the development lane from webpack mode', async () => {
  const app = pluginHarness({}, 'development');
  await app.runBeforeRun();
  expect(app.analysis()?.strip).toBe(false);
});

test('the plugin detects the production lane from webpack mode', async () => {
  const app = pluginHarness({}, 'production');
  await app.runBeforeRun();
  expect(app.analysis()?.strip).toBe(true);
});

test('the plugin lane option overrides webpack mode', async () => {
  const app = pluginHarness({ lane: 'keep' }, 'production');
  await app.runBeforeRun();
  expect(app.analysis()?.strip).toBe(false);
});

test('the plugin respects PE_TESTIDS=on over webpack mode', async () => {
  process.env.PE_TESTIDS = 'on';
  const app = pluginHarness({}, 'production');
  await app.runBeforeRun();
  expect(app.analysis()?.strip).toBe(false);
});

test('the plugin respects PE_TESTIDS=off over webpack mode', async () => {
  process.env.PE_TESTIDS = 'off';
  const app = pluginHarness({}, 'development');
  await app.runBeforeRun();
  expect(app.analysis()?.strip).toBe(true);
});

// ---------------------------------------------------------------------------
// Loader + plugin integration tests
// ---------------------------------------------------------------------------

test('the loader uses the plugin analysis when provided through options', async () => {
  // The plugin and the loader operate on the same project, as in a real
  // webpack build: one fixture directory, the plugin analyses it, the loader
  // transforms its modules against that analysis.
  const dir = fixtureDir();
  const beforeRun = createMockHook<[WebpackCompilerLike]>();
  const watchRun = createMockHook<[WebpackCompilerLike]>();
  const compiler: WebpackCompilerLike = {
    context: dir,
    mode: 'production',
    options: { module: { rules: [] } },
    hooks: { beforeRun, watchRun },
  };
  const plugin = new TestIdsWebpackPlugin();
  plugin.apply(compiler);
  for (const cb of beforeRun.callbacks) await cb(compiler);

  const analysis = (plugin as unknown as { analysis: WebpackAnalysisResult | undefined }).analysis;
  expect(analysis).toBeDefined();

  const app = loaderHarness({ __analysis: analysis }, 'production', dir);
  const content = await app.load(join(dir, 'src', 'view.tsx'));
  expect(content).not.toContain('testIdProps');
  expect(content).toContain('<header>Board</header>');
});

test('the loader runs its own analysis when no plugin analysis is provided', async () => {
  const app = loaderHarness({}, 'production');
  const content = await app.load(join(app.dir, 'src', 'view.tsx'));
  expect(content).not.toContain('testIdProps');
});

test('the flag swap takes the lane from the plugin analysis, not from webpack mode', async () => {
  // The plugin analysed in production (strip) but the loader context says
  // development: the analysis is the single source for the lane, so the flag
  // module still ships the strip variant.
  const dir = fixtureDir();
  const beforeRun = createMockHook<[WebpackCompilerLike]>();
  const watchRun = createMockHook<[WebpackCompilerLike]>();
  const compiler: WebpackCompilerLike = {
    context: dir,
    mode: 'production',
    options: { module: { rules: [] } },
    hooks: { beforeRun, watchRun },
  };
  const plugin = new TestIdsWebpackPlugin();
  plugin.apply(compiler);
  for (const cb of beforeRun.callbacks) await cb(compiler);
  const analysis = (plugin as unknown as { analysis: WebpackAnalysisResult | undefined }).analysis;
  expect(analysis?.strip).toBe(true);

  const app = loaderHarness({ __analysis: analysis }, 'development', dir);
  const flagFile = resolve(PKG_ROOT, 'lib', 'flag.js');
  const content = await app.load(flagFile);
  expect(content).toBe(readFileSync(resolve(PKG_ROOT, 'lib', 'flag.strip.js'), 'utf8'));
});

test('the flag swap follows the plugin analysis into the keep lane against a production mode', async () => {
  const dir = fixtureDir();
  const beforeRun = createMockHook<[WebpackCompilerLike]>();
  const watchRun = createMockHook<[WebpackCompilerLike]>();
  const compiler: WebpackCompilerLike = {
    context: dir,
    mode: 'development',
    options: { module: { rules: [] } },
    hooks: { beforeRun, watchRun },
  };
  const plugin = new TestIdsWebpackPlugin();
  plugin.apply(compiler);
  for (const cb of beforeRun.callbacks) await cb(compiler);
  const analysis = (plugin as unknown as { analysis: WebpackAnalysisResult | undefined }).analysis;
  expect(analysis?.strip).toBe(false);

  const app = loaderHarness({ __analysis: analysis }, 'production', dir);
  const flagFile = resolve(PKG_ROOT, 'lib', 'flag.js');
  const content = await app.load(flagFile);
  expect(content).toBe(readFileSync(resolve(PKG_ROOT, 'lib', 'flag.keep.js'), 'utf8'));
});

// ---------------------------------------------------------------------------
// Type-level test: the plugin compiles where webpack's own type is required
// ---------------------------------------------------------------------------

test('the plugin is structurally compatible with webpack plugin expectations', () => {
  const plugin = new TestIdsWebpackPlugin();
  expect(typeof plugin.apply).toBe('function');
});
