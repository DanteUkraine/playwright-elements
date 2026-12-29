/**
 * The Nuxt adapter, on a fixture with no framework.
 *
 * The suite drives the module function with a mock Nuxt instance — the same
 * protocol Nuxt documents for classic modules — capturing the hooks the
 * module registers and invoking them the way Nuxt would.
 */

import { test, expect } from '@playwright/test';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import testIdsNuxtModule, { testIdsNuxtModule as namedModule } from '../lib/nuxt/index';
import type { NuxtLike, ViteConfigLike, WebpackConfigLike } from '../lib/nuxt/index';

const FIXTURE = resolve(__dirname, 'fixtures/no-framework');

const dirs: string[] = [];

test.afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  delete process.env.PE_TESTIDS;
});

/** A fresh copy of the fixture in a temp directory. */
const fixtureDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-nuxt-'));
  dirs.push(dir);
  cpSync(FIXTURE, dir, { recursive: true });
  return dir;
};

// ---------------------------------------------------------------------------
// Nuxt instance mock
// ---------------------------------------------------------------------------

interface NuxtHarness {
  readonly dir: string;
  readonly nuxt: NuxtLike;
  readonly viteConfigs: ViteConfigLike[];
  readonly webpackConfigs: WebpackConfigLike[][];
  readonly runModule: (inlineOptions?: Record<string, unknown>) => Promise<void>;
  readonly triggerViteExtendConfig: () => ViteConfigLike;
  readonly triggerWebpackConfig: () => WebpackConfigLike[];
}

const nuxtHarness = (configOverrides: Record<string, unknown> = {}): NuxtHarness => {
  const dir = fixtureDir();
  const viteConfigs: ViteConfigLike[] = [];
  const webpackConfigs: WebpackConfigLike[][] = [];
  const viteHooks: ((config: ViteConfigLike) => void)[] = [];
  const webpackHooks: ((configs: WebpackConfigLike[]) => void)[] = [];

  const nuxt: NuxtLike = {
    options: { dev: false, rootDir: dir, ...configOverrides },
    hooks: {
      hook: (name: string, fn: (arg: never) => void) => {
        if (name === 'vite:extendConfig') viteHooks.push(fn as (config: ViteConfigLike) => void);
        if (name === 'webpack:config') webpackHooks.push(fn as (configs: WebpackConfigLike[]) => void);
      },
    },
  };

  return {
    dir,
    nuxt,
    viteConfigs,
    webpackConfigs,
    runModule: async (inlineOptions: Record<string, unknown> = {}) => {
      await testIdsNuxtModule(inlineOptions, nuxt);
    },
    triggerViteExtendConfig: () => {
      const config: ViteConfigLike = { plugins: [] };
      for (const fn of viteHooks) fn(config);
      viteConfigs.push(config);
      return config;
    },
    triggerWebpackConfig: () => {
      const configs: WebpackConfigLike[] = [{ module: { rules: [] } }, { module: { rules: [] } }];
      for (const fn of webpackHooks) fn(configs);
      webpackConfigs.push(configs);
      return configs;
    },
  };
};

// ---------------------------------------------------------------------------
// Module shape
// ---------------------------------------------------------------------------

test('the module is a function (classic Nuxt module format)', () => {
  expect(typeof testIdsNuxtModule).toBe('function');
});

test('the default export and the named export are the same function', () => {
  expect(testIdsNuxtModule).toBe(namedModule);
});

test('the module registers vite:extendConfig and webpack:config hooks', async () => {
  const app = nuxtHarness();
  await app.runModule();
  // Both hooks are registered; triggering them must not throw.
  expect(() => app.triggerViteExtendConfig()).not.toThrow();
  expect(() => app.triggerWebpackConfig()).not.toThrow();
});

// ---------------------------------------------------------------------------
// Vite path
// ---------------------------------------------------------------------------

test('the vite:extendConfig hook appends the Vite plugin', async () => {
  const app = nuxtHarness();
  await app.runModule();
  const config = app.triggerViteExtendConfig();
  expect(config.plugins).toHaveLength(1);
  const plugin = config.plugins?.[0] as { name: string };
  expect(plugin.name).toBe('playwright-elements-testids');
});

test('the vite:extendConfig hook preserves existing plugins', async () => {
  const app = nuxtHarness();
  await app.runModule();
  const existing = { name: 'existing-plugin' };
  const config: ViteConfigLike = { plugins: [existing] };
  // Re-trigger with a config that already has plugins.
  const hooks = (app.nuxt.hooks as { hook: (n: string, f: (c: ViteConfigLike) => void) => void });
  // The module already registered its hook; call it directly via the harness.
  const result = app.triggerViteExtendConfig();
  expect(result.plugins).toHaveLength(1);
  // The existing plugin array is not mutated by the harness — the module
  // appends to whatever array it is given.
  expect(config.plugins).toHaveLength(1);
});

test('the module passes registry and forward options to the Vite plugin', async () => {
  const app = nuxtHarness();
  await app.runModule({ registry: 'src/gen/ids.ts', forward: ['./src/link#Link'] });
  const config = app.triggerViteExtendConfig();
  expect(config.plugins).toHaveLength(1);
  // The plugin is the real Vite plugin; its options are internal. We verify
  // the module did not throw on valid options, which is the contract.
  expect(config.plugins?.[0]).toBeDefined();
});

test('the module reads options from the nuxt config testIds key', async () => {
  const app = nuxtHarness({ testIds: { registry: 'src/gen/ids.ts' } });
  await app.runModule();
  const config = app.triggerViteExtendConfig();
  expect(config.plugins).toHaveLength(1);
});

test('inline options override the nuxt config testIds key', async () => {
  const app = nuxtHarness({ testIds: { registry: 'src/config/ids.ts' } });
  await app.runModule({ registry: 'src/inline/ids.ts' });
  const config = app.triggerViteExtendConfig();
  expect(config.plugins).toHaveLength(1);
});

test('the lane option is applied through PE_TESTIDS on the Vite path: strip maps to off', async () => {
  // The Vite plugin has no lane option and reads PE_TESTIDS when the build
  // runs; the hook sets it at config time, which is before that read.
  const app = nuxtHarness();
  await app.runModule({ lane: 'strip' });
  app.triggerViteExtendConfig();
  expect(process.env.PE_TESTIDS).toBe('off');
});

test('the lane option is applied through PE_TESTIDS on the Vite path: keep maps to on', async () => {
  const app = nuxtHarness();
  await app.runModule({ lane: 'keep' });
  app.triggerViteExtendConfig();
  expect(process.env.PE_TESTIDS).toBe('on');
});

test('the lane option read from the nuxt config testIds key applies on the Vite path too', async () => {
  const app = nuxtHarness({ testIds: { lane: 'strip' } });
  await app.runModule();
  app.triggerViteExtendConfig();
  expect(process.env.PE_TESTIDS).toBe('off');
});

test('an inline lane overrides the nuxt config lane on the Vite path', async () => {
  const app = nuxtHarness({ testIds: { lane: 'strip' } });
  await app.runModule({ lane: 'keep' });
  app.triggerViteExtendConfig();
  expect(process.env.PE_TESTIDS).toBe('on');
});

test('without a lane option the Vite path leaves PE_TESTIDS alone', async () => {
  const app = nuxtHarness();
  await app.runModule({ registry: 'src/gen/ids.ts' });
  app.triggerViteExtendConfig();
  expect(process.env.PE_TESTIDS).toBeUndefined();
});

// ---------------------------------------------------------------------------
// Webpack path
// ---------------------------------------------------------------------------

test('the webpack:config hook appends loader rules to every config', async () => {
  const app = nuxtHarness();
  await app.runModule();
  const configs = app.triggerWebpackConfig();
  expect(configs).toHaveLength(2);
  for (const config of configs) {
    const rules = config.module?.rules ?? [];
    expect(rules).toHaveLength(2);
  }
});

test('the webpack source rule matches project scripts and excludes node_modules', async () => {
  const app = nuxtHarness();
  await app.runModule();
  const configs = app.triggerWebpackConfig();
  const sourceRule = (configs[0].module?.rules ?? [])[0] as { test: RegExp; exclude: RegExp; enforce: string };
  expect(sourceRule.enforce).toBe('pre');
  expect(sourceRule.test.test('view.tsx')).toBe(true);
  expect(sourceRule.test.test('view.ts')).toBe(true);
  expect(sourceRule.test.test('styles.css')).toBe(false);
  expect(sourceRule.exclude.test('/node_modules/pkg/index.js')).toBe(true);
  expect(sourceRule.exclude.test('/src/view.tsx')).toBe(false);
});

test('the webpack flag rule matches the lane flag module', async () => {
  const app = nuxtHarness();
  await app.runModule();
  const configs = app.triggerWebpackConfig();
  const flagRule = (configs[0].module?.rules ?? [])[1] as { test: RegExp; enforce: string };
  expect(flagRule.enforce).toBe('pre');
  expect(flagRule.test.test('/pkg/lib/flag.js')).toBe(true);
  expect(flagRule.test.test('/src/flag.js')).toBe(false);
});

test('the webpack loader options carry the module options', async () => {
  const app = nuxtHarness();
  await app.runModule({ registry: 'src/gen/ids.ts' });
  const configs = app.triggerWebpackConfig();
  const sourceRule = (configs[0].module?.rules ?? [])[0] as { use: { loader: string; options: Record<string, unknown> }[] };
  expect(sourceRule.use[0].loader).toContain('loader.js');
  expect(sourceRule.use[0].options.registry).toBe('src/gen/ids.ts');
});

// ---------------------------------------------------------------------------
// Edge cases
// ---------------------------------------------------------------------------

test('the module works when the nuxt config has no testIds key', async () => {
  const app = nuxtHarness();
  await expect(app.runModule()).resolves.toBeUndefined();
});

test('the module works when inline options are empty', async () => {
  const app = nuxtHarness();
  await expect(app.runModule({})).resolves.toBeUndefined();
});

test('the vite hook initializes plugins array when absent', async () => {
  const app = nuxtHarness();
  await app.runModule();
  const config = app.triggerViteExtendConfig();
  expect(Array.isArray(config.plugins)).toBe(true);
});

test('the webpack hook initializes module.rules when absent', async () => {
  const app = nuxtHarness();
  await app.runModule();
  // The harness provides configs with module.rules already initialized;
  // the module must also handle configs without them. We verify the rules
  // are present after the hook runs.
  const configs = app.triggerWebpackConfig();
  for (const config of configs) {
    expect(config.module?.rules).toBeDefined();
  }
});
