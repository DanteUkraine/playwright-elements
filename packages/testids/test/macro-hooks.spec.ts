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

  test('a namespace import is the same helper; an explicit argument form is refused', async () => {
    const code = [
      `import * as ids from '@playwright-elements/testids/strippable';`,
      `export const Card = ({ rest }: { rest: object }) => <div {...ids.omitTestIdAttribute(rest)} />;`,
      ``,
    ].join('\n');
    const root = project({ 'src/Card.tsx': code });
    const plugin = await start(root);
    const result = await transform(plugin, join(root, 'src/Card.tsx'), code);
    expect(result.code).toContain('omitTestIdAttribute(rest, void 0, true)');

    // An explicit attribute or strip argument is the caller's own decision: the
    // adapter pins only the one-argument form, so the call could keep the
    // policed attribute in production. It is refused on a DOM element instead
    // of being trusted (the old build left the call alone and shipped it).
    const explicit = [
      `import * as ids from '@playwright-elements/testids/strippable';`,
      `export const Own = ({ rest }: { rest: object }) => <div {...ids.omitTestIdAttribute(rest, undefined, false)} />;`,
      ``,
    ].join('\n');
    const explicitRoot = project({ 'src/Card.tsx': explicit });
    await expect(start(explicitRoot)).rejects.toThrow(/UNSAFE_SPREAD[\s\S]*one-argument form/);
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
      // The hook is awaited like the bundler awaits it: `buildEnd` resolves the
      // module graph through `this.resolve`, which is asynchronous.
      await plugin.buildEnd.call({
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

  test('a dynamic import of the test runtime fails; type-only imports do not', async () => {
    const dynamic = `export async function start() {\n  const { stampId } = await import('@playwright-elements/testids/stamp');\n  return stampId('review.extra');\n}\n`;
    const types = [
      `import type { TestId } from '@playwright-elements/testids/builder';`,
      `export type Runtime = typeof import('@playwright-elements/testids/stamp');`,
      `export const typed: TestId<'review.extra'> = 'review-extra';`,
      ``,
    ].join('\n');
    const root = project({
      'src/App.tsx': `export const App = () => <div {...testIdProps('app.root')}>x</div>;\n`,
      'src/dynamic.ts': dynamic,
      'src/types.ts': types,
    });
    const plugin = await start(root);
    await transform(plugin, join(root, 'src/dynamic.ts'), dynamic);
    await transform(plugin, join(root, 'src/types.ts'), types);
    const message = await runBuildEnd(
      root,
      [join(root, 'src/dynamic.ts'), join(root, 'src/types.ts')],
      plugin,
    );
    // The dynamic import loads the same runtime in its own chunk; `import type`
    // and `typeof import(...)` exist only for typing and never reach the bundle.
    expect(message).toContain('MACRO_RUNTIME_IMPORT');
    expect(message).toContain('src/dynamic.ts:2:');
    expect(message).not.toContain('src/types.ts');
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

test.describe('macro transform: a bundled module is judged by the analyzer itself', () => {
  test('an out-of-project TSX module still fails on a computed spread and keeps a readable one', async () => {
    const root = project({ 'src/App.tsx': `export const App = () => <div {...testIdProps('app.root')}>x</div>;\n` });
    const plugin = await start(root);
    mkdirSync(join(root, 'extra'), { recursive: true });

    // No tsconfig includes this file, but Vite really bundles it: the stamp
    // branch used to return before the spread verdict, so the attribute shipped.
    const computed = `const attr = ['data', 'testid'].join('-');\nconst props = { [attr]: 'outside-raw', title: 'Outside' };\nexport const View = () => <aside {...props}>Outside</aside>;\n`;
    writeFileSync(join(root, 'extra/View.tsx'), computed);
    const refused = await transform(plugin, join(root, 'extra/View.tsx'), computed);
    expect(refused.error).toContain('RAW_ATTRIBUTE');
    expect(refused.error).toContain('computed at runtime');
    expect(refused.error).toContain('extra/View.tsx:2:');

    // A readable literal with ordinary keys stays legal outside the project too.
    const safe = `const props = { title: 'safe' };\nexport const Safe = () => <aside {...props}>Safe</aside>;\n`;
    writeFileSync(join(root, 'extra/Safe.tsx'), safe);
    const accepted = await transform(plugin, join(root, 'extra/Safe.tsx'), safe);
    expect(accepted.error).toBeUndefined();
  });

  test('the helper is matched by binding, never by the imported alias text', async () => {
    const code = [
      `import { omitTestIdAttribute as forward } from '@playwright-elements/testids/strippable';`,
      `export function label(forward: (...args: unknown[]) => string) { return forward({}); }`,
      `export const text = label((...args) => String(args.length) + ':' + String(args[2]));`,
      `export const Card = (rest: { title: string }) => <article {...forward(rest)}>x</article>;`,
      ``,
    ].join('\n');
    const root = project({ 'src/Card.tsx': code });
    const plugin = await start(root);
    const result = await transform(plugin, join(root, 'src/Card.tsx'), code);
    expect(result.error).toBeUndefined();
    // The import binding at the JSX spread is pinned ...
    expect(result.code).toContain('forward(rest, void 0, true)');
    // ... and the local parameter that merely spells the alias is untouched.
    expect(result.code).toContain('return forward({});');
    expect(result.code).toContain('String(args.length) + \':\' + String(args[2])');
  });

  test('a plain module whose only helper is shadowed is not rewritten', async () => {
    const code = [
      `import { omitTestIdAttribute } from '@playwright-elements/testids/strippable';`,
      `export function own(omitTestIdAttribute: (props: object) => object, props: object) {`,
      `  return omitTestIdAttribute(props);`,
      `}`,
      ``,
    ].join('\n');
    const root = project({ 'src/App.tsx': `export const App = () => <div {...testIdProps('app.root')}>x</div>;\n`, 'src/own.ts': code });
    const plugin = await start(root);
    const result = await transform(plugin, join(root, 'src/own.ts'), code);
    expect(result.code).toBeNull();
  });
});

test.describe('macro dev: a module replaces its records whole', () => {
  test('a path moved between two files is not reported against stale text', async () => {
    const view = (path: string) => `export const A = () => <div {...testIdProps('${path}')}>a</div>;\n`;
    const root = project({
      'src/A.tsx': view('watchlist.root'),
      'src/B.tsx': view('watchlist.extra'),
    });
    const plugin = await start(root);
    const a = join(root, 'src/A.tsx');
    const b = join(root, 'src/B.tsx');
    expect((await transform(plugin, a, view('watchlist.root'))).error).toBeUndefined();
    expect((await transform(plugin, b, view('watchlist.extra'))).error).toBeUndefined();

    // A releases watchlist.root.
    writeFileSync(a, view('watchlist.renamed'));
    expect((await transform(plugin, a, view('watchlist.renamed'))).error).toBeUndefined();

    // B takes the freed path: A's stale record must not be the "other location".
    writeFileSync(b, view('watchlist.root'));
    const moved = await transform(plugin, b, view('watchlist.root'));
    expect(moved.error).toBeUndefined();

    // Deleting A frees watchlist.renamed for B without a restart.
    rmSync(a);
    writeFileSync(b, view('watchlist.renamed'));
    const afterDelete = await transform(plugin, b, view('watchlist.renamed'));
    expect(afterDelete.error).toBeUndefined();
  });
});
