/**
 * In-process contract of the MACRO-mode hooks.
 *
 * The end-to-end specs drive `vite build` in a child process, where the plugin
 * is loaded from the fixture's own copy of the package: the code that ships in
 * `lib/` is exercised but not measured. These tests call the hooks directly
 * against temp projects, so the production-graph rules - the helper forcing, the
 * out-of-project refusal, the legacy scan, the registry/runtime import audit and
 * the artifact residue scan - are covered where the adapter ships.
 */

import { test, expect } from '@playwright/test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { testIdsPlugin, type TestIdsVitePlugin } from '../lib/vite/index';

const dirs: string[] = [];

/** A temp project: `{ 'src/App.tsx': '...' }` plus whatever the test needs. */
const project = (files: Record<string, string>, tsconfig: Record<string, unknown> = { include: ['src'] }): string => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-macro-hooks-'));
  dirs.push(dir);
  writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { jsx: 'react-jsx', strict: true, skipLibCheck: true, noEmit: true, module: 'ESNext', moduleResolution: 'bundler' }, ...tsconfig }));
  for (const [file, content] of Object.entries(files)) {
    const full = join(dir, file);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }
  return dir;
};

test.afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  delete process.env.PE_TESTIDS;
});

/** Starts a macro-mode plugin on `root`; a rejection carries the reported message. */
const start = async (root: string, options: Parameters<typeof testIdsPlugin>[0] = {}): Promise<TestIdsVitePlugin> => {
  const plugin = testIdsPlugin({ macro: true, ...options });
  plugin.configResolved({ root, command: 'build' });
  await plugin.buildStart.call({ error: (message: string | { message: string }): never => { throw new Error(typeof message === 'string' ? message : message.message); } });
  return plugin;
};

/** Runs `transform`, returning the code or the diagnostic the hook reported. */
const transform = async (
  plugin: TestIdsVitePlugin,
  file: string,
  code: string,
): Promise<{ code: string | null; error?: string }> => {
  const context = {
    error(message: string | { message: string }): never {
      throw new Error(typeof message === 'string' ? message : message.message);
    },
  };
  try {
    const result = await plugin.transform.call(context, code, file);
    return { code: result?.code ?? null };
  } catch (error) {
    return { code: null, error: error instanceof Error ? error.message : String(error) };
  }
};

const LEGACY = `import { defineTestId } from '@playwright-elements/testids';\nexport const legacyTitle = defineTestId('legacy.title');\n`;

test.describe('macro buildStart: the whole project, judged like the CLI', () => {
  test('a legacy defineTestId declaration fails the build with its coordinates', async () => {
    const root = project({ 'src/App.tsx': `export const App = () => <div {...testIdProps('app.root')}>x</div>;\n`, 'src/legacy.ts': LEGACY });
    await expect(start(root)).rejects.toThrow(/src\/legacy\.ts:2:\d+ \[LEGACY_DECLARATION\]/);
  });

  test('the generated registry is the CLI output, not a legacy declaration', async () => {
    // The file legitimately holds defineTestId calls; it is excluded from the
    // legacy scan and instead may not be imported by application code.
    const root = project({
      'src/App.tsx': `export const App = () => <div {...testIdProps('app.root')}>x</div>;\n`,
      'src/testIds/registry.generated.ts': LEGACY,
    });
    const plugin = await start(root);
    expect(plugin.name).toBe('playwright-elements-testids');
  });

  test('the registry option names the generated file', async () => {
    const root = project({
      'src/App.tsx': `export const App = () => <div {...testIdProps('app.root')}>x</div>;\n`,
      'src/ids/registry.ts': LEGACY,
    });
    await expect(start(root, { registry: 'src/ids/registry.ts' })).resolves.toBeDefined();
  });
});

test.describe('macro transform: the forwarding helper is pinned to the lane', () => {
  const CARD = [
    `import { omitTestIdAttribute } from '@playwright-elements/testids/strippable';`,
    `export default function Card({ title, ...rest }: { title: string }) {`,
    `  return <article title={title} {...omitTestIdAttribute(rest)}>{title}</article>;`,
    `}`,
    ``,
  ].join('\n');

  test('a stripping build writes true and a fold-proof attribute argument', async () => {
    const root = project({ 'src/Card.tsx': CARD });
    const plugin = await start(root);
    const result = await transform(plugin, join(root, 'src/Card.tsx'), CARD);
    expect(result.error).toBeUndefined();
    expect(result.code).toContain('omitTestIdAttribute(rest, void 0, true)');
    // no literal the artifact scan would refuse
    expect(result.code).not.toContain('"data-testid"');
  });

  test('the E2E lane writes false, so the attribute stays', async () => {
    process.env.PE_TESTIDS = 'on';
    const root = project({ 'src/Card.tsx': CARD });
    const plugin = await start(root);
    const result = await transform(plugin, join(root, 'src/Card.tsx'), CARD);
    expect(result.code).toContain('omitTestIdAttribute(rest, void 0, false)');
  });

  test('a namespace import is the same helper; two arguments are left alone', async () => {
    const code = [
      `import * as ids from '@playwright-elements/testids/strippable';`,
      `export const Card = ({ rest }: { rest: object }) => <div {...ids.omitTestIdAttribute(rest)} />;`,
      `export const Own = ({ rest }: { rest: object }) => <div {...ids.omitTestIdAttribute(rest, 'data-qa')} />;`,
      ``,
    ].join('\n');
    const root = project({ 'src/Card.tsx': code });
    const plugin = await start(root);
    const result = await transform(plugin, join(root, 'src/Card.tsx'), code);
    expect(result.code).toContain("omitTestIdAttribute(rest, void 0, true)");
    expect(result.code).toContain("omitTestIdAttribute(rest, 'data-qa')");
  });

  test('a plain .ts module that calls the helper is pinned too', async () => {
    const code = [
      `import { omitTestIdAttribute } from '@playwright-elements/testids/strippable';`,
      `export const clean = (rest: Record<string, unknown>): Record<string, unknown> => omitTestIdAttribute(rest);`,
      ``,
    ].join('\n');
    const root = project({ 'src/Card.tsx': `export const App = () => <div {...testIdProps('app.root')}>x</div>;\n`, 'src/clean.ts': code });
    const plugin = await start(root);
    const result = await transform(plugin, join(root, 'src/clean.ts'), code);
    expect(result.code).toContain('omitTestIdAttribute(rest, void 0, true)');
  });

  test('an unrelated module is returned untouched', async () => {
    const code = `export const add = (a: number, b: number): number => a + b;\n`;
    const root = project({ 'src/App.tsx': `export const App = () => <div {...testIdProps('app.root')}>x</div>;\n`, 'src/add.ts': code });
    const plugin = await start(root);
    expect((await transform(plugin, join(root, 'src/add.ts'), code)).code).toBeNull();
  });
});

test.describe('macro transform: project boundary and cross-file uniqueness', () => {
  test('a stamp in a file no tsconfig includes is refused with the coordinates and the remedy', async () => {
    const root = project({ 'src/App.tsx': `export const App = () => <div {...testIdProps('app.root')}>x</div>;\n` });
    const plugin = await start(root);
    mkdirSync(join(root, 'extra'), { recursive: true });
    const code = `export const View = () => <div {...testIdProps('watchlist.extra')}>x</div>;\n`;
    writeFileSync(join(root, 'extra/View.tsx'), code);
    const result = await transform(plugin, join(root, 'extra/View.tsx'), code);
    expect(result.error).toContain('MACRO_OUT_OF_PROJECT');
    expect(result.error).toContain('watchlist.extra');
    expect(result.error).toContain('extra/View.tsx:1:');
    expect(result.error).toContain('include');
  });

  test('a duplicate added after buildStart fails the transform that saw it', async () => {
    const root = project({ 'src/App.tsx': `export const App = () => <div {...testIdProps('app.root')}>x</div>;\n` });
    const plugin = await start(root);
    const code = `export const Other = () => <div {...testIdProps('app.root')}>y</div>;\n`;
    writeFileSync(join(root, 'src/Other.tsx'), code);
    const result = await transform(plugin, join(root, 'src/Other.tsx'), code);
    expect(result.error).toContain('DUPLICATE_PATH');
    // Removing it clears the verdict without a restart.
    const clean = `export const Other = () => <div {...testIdProps('app.other')}>y</div>;\n`;
    writeFileSync(join(root, 'src/Other.tsx'), clean);
    const after = await transform(plugin, join(root, 'src/Other.tsx'), clean);
    expect(after.error).toBeUndefined();
    // A `vite build` strips: the verdict was cleared and the spread is gone.
    expect(after.code).toContain('<div>y</div>');
    expect(after.code).not.toContain('testIdProps');
  });
});

test.describe('macro buildEnd: the production graph may not depend on the test runtime', () => {
  const runBuildEnd = async (root: string, ids: readonly string[], plugin: TestIdsVitePlugin): Promise<string | undefined> => {
    const reported: string[] = [];
    try {
      plugin.buildEnd.call({
        getModuleIds: () => ids,
        error(message: string | { message: string }): never {
          const text = typeof message === 'string' ? message : message.message;
          reported.push(text);
          throw new Error(text);
        },
      });
    } catch {
      /* `error` throws, exactly like the bundler does */
    }
    return reported[0];
  };

  test('importing the generated registry and the package root is refused with both locations', async () => {
    const registryUser = [
      `import { ids } from './testIds/registry.generated';`,
      `export const RegistryUser = () => <b>{ids.watchlist.root}</b>;`,
      ``,
    ].join('\n');
    const runtimeUser = `import { testIds } from '@playwright-elements/testids';\nexport const q = testIds.anySelector();\n`;
    const root = project({
      'src/App.tsx': `export const App = () => <div {...testIdProps('watchlist.root')}>x</div>;\n`,
      // The generated registry is on disk (it is the CLI's output, and it
      // legitimately holds defineTestId calls - see the exclusion above).
      'src/testIds/registry.generated.ts': `import { stampId } from '@playwright-elements/testids/stamp';\nexport const ids = { watchlist: { root: stampId('watchlist.root') } };\n`,
      'src/RegistryUser.tsx': registryUser,
      'src/runtime.ts': runtimeUser,
    });
    const plugin = await start(root);
    await transform(plugin, join(root, 'src/RegistryUser.tsx'), registryUser);
    await transform(plugin, join(root, 'src/runtime.ts'), runtimeUser);
    const message = await runBuildEnd(root, [join(root, 'src/RegistryUser.tsx'), join(root, 'src/runtime.ts')], plugin);
    expect(message).toContain('MACRO_REGISTRY_IMPORT');
    expect(message).toContain('src/RegistryUser.tsx:1:');
    expect(message).toContain('MACRO_RUNTIME_IMPORT');
    expect(message).toContain('src/runtime.ts:1:');
    expect(message).toContain('strippable');
  });

  test('the E2E lane may import the registry; a stripping build does not inherit it', async () => {
    process.env.PE_TESTIDS = 'on';
    const registryUser = `import { ids } from './testIds/registry.generated';\nexport const value = ids.watchlist.root;\n`;
    const root = project({
      'src/App.tsx': `export const App = () => <div {...testIdProps('watchlist.root')}>x</div>;\n`,
      'src/RegistryUser.tsx': registryUser,
    });
    const plugin = await start(root);
    await transform(plugin, join(root, 'src/RegistryUser.tsx'), registryUser);
    expect(await runBuildEnd(root, [join(root, 'src/RegistryUser.tsx')], plugin)).toBeUndefined();
  });
});

test.describe('generateBundle: residue is a CALL, not a spelling', () => {
  const runBundle = (plugin: TestIdsVitePlugin, bundle: Record<string, unknown>): string | undefined => {
    const reported: string[] = [];
    try {
      plugin.generateBundle.handler.call(
        {
          error(message: string | { message: string }): never {
            const text = typeof message === 'string' ? message : message.message;
            reported.push(text);
            throw new Error(text);
          },
        },
        {},
        bundle,
      );
    } catch {
      /* reported */
    }
    return reported[0];
  };

  test('a visible label that spells a stamp call passes', async () => {
    const root = project({ 'src/App.tsx': `export const App = () => <p>{'Example testIdProps(example)'}</p>;\n` });
    const plugin = await start(root);
    const bundle = {
      'assets/main.js': {
        fileName: 'assets/main.js',
        code: `const label = "Example testIdProps(example)";\nconsole.log(label);\n`,
      },
    };
    expect(runBundle(plugin, bundle)).toBeUndefined();
  });

  test('a real leftover call is UNSTRIPPED_MACRO with the chunk name', async () => {
    const root = project({ 'src/App.tsx': `export const App = () => <div {...testIdProps('app.root')}>x</div>;\n` });
    const plugin = await start(root);
    const bundle = {
      'assets/main.js': { fileName: 'assets/main.js', code: `const props = testIdProps('app.root');\n` },
    };
    const message = runBundle(plugin, bundle);
    expect(message).toContain('UNSTRIPPED_MACRO');
    expect(message).toContain('assets/main.js');
  });

  test('a ?raw copy of a source file is data, and a real attribute still fails', async () => {
    const root = project({ 'src/App.tsx': `export const App = () => <div {...testIdProps('app.root')}>x</div>;\n` });
    const plugin = await start(root);
    // The raw copy ships the SOURCE as one string literal - including the word
    // testIdProps - and no call survives.
    const raw = { 'assets/main.js': { fileName: 'assets/main.js', code: `export const source = "const A = () => <div {...testIdProps('app.root')}>x</div>;";\n` } };
    expect(runBundle(plugin, raw)).toBeUndefined();
    const attribute = { 'assets/main.js': { fileName: 'assets/main.js', code: `const props = { "data-testid": "raw" };\n` } };
    expect(runBundle(plugin, attribute)).toContain('RETAINED_ATTRIBUTE');
  });
});
