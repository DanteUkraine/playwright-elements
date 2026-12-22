/**
 * The esbuild adapter, on a fixture with no React.
 *
 * The suite drives the adapter's own hooks — `onStart`, `onResolve` and
 * `onLoad` — with the protocol esbuild documents, and the last tests run the
 * real binary (`esbuild` is a devDependency of this package) against a fixture
 * with no framework: the hooks and the artifact are both covered.
 */

import { test, expect } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import {
  testIdsPlugin,
  type EsbuildBuild,
  type EsbuildEndResult,
  type EsbuildLoadResult,
  type EsbuildPlugin,
  type EsbuildPluginOptions,
  type EsbuildResolveResult,
} from '../lib/esbuild/index';
import { pathKey } from '../src/vite/paths';

const FIXTURE = resolve(__dirname, 'fixtures/no-framework');

interface Harness {
  readonly dir: string;
  readonly start: () => Promise<void>;
  readonly load: (file: string) => Promise<EsbuildLoadResult | null>;
  readonly resolve: (specifier: string, importer: string) => EsbuildResolveResult | null;
  readonly end: () => EsbuildEndResult | null;
  readonly loaded: string[];
}

const dirs: string[] = [];

/**
 * A fake esbuild build; `shared` runs a second build of one directory through one plugin instance,
 * and `withoutEnd` drops the end hook, as a build object typed for 2.0.1 has none.
 */
const harness = (
  options: EsbuildPluginOptions = {},
  shared?: { readonly dir: string; readonly plugin: EsbuildPlugin; readonly bundle: boolean; readonly withoutEnd?: boolean },
): Harness => {
  const dir = shared?.dir ?? mkdtempSync(join(tmpdir(), 'pe-esbuild-'));
  if (!shared) {
    dirs.push(dir);
    cpSync(FIXTURE, dir, { recursive: true });
  }
  const loaded: string[] = [];
  let startHook: (() => Promise<void> | void) | undefined;
  let endHook: (() => EsbuildEndResult | null) | undefined;
  let loadHook: ((args: { path: string }) => Promise<EsbuildLoadResult | null> | EsbuildLoadResult | null) | undefined;
  // esbuild consults a callback only when its filter matches, in the order the
  // plugin registered them; the harness has to do the same or the filters stop
  // being part of the contract under test.
  const resolveHooks: { filter: RegExp; callback: (args: { path: string; importer: string }) => EsbuildResolveResult | null }[] = [];
  const plugin = shared?.plugin ?? testIdsPlugin(options);
  // By default a bundling build with this plugin first: the one where esbuild hands it the paths to resolve.
  const build: EsbuildBuild = {
    initialOptions: { absWorkingDir: dir, bundle: shared?.bundle ?? true, plugins: [plugin] },
    onStart: (callback) => {
      startHook = callback;
    },
    ...(shared?.withoutEnd
      ? {}
      : {
          onEnd: (callback: () => EsbuildEndResult | null) => {
            endHook = callback;
          },
        }),
    onLoad: (_options, callback) => {
      loadHook = callback;
    },
    onResolve: (options, callback) => {
      resolveHooks.push({ filter: options.filter, callback });
    },
  };
  plugin.setup(build);
  if (!startHook || !loadHook || !resolveHooks.length) throw new Error('the plugin did not register its hooks');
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
    resolve: (specifier, importer) => {
      for (const { filter, callback } of resolveHooks) {
        const result = filter.test(specifier) ? callback({ path: specifier, importer }) : null;
        if (result) return result;
      }
      return null;
    },
    end: () => endHook?.() ?? null,
  };
};

test.afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

test("the plugin is an esbuild Plugin: it compiles where esbuild's own type is required", () => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-esbuild-types-'));
  dirs.push(dir);
  const file = join(dir, 'build.ts');
  writeFileSync(
    file,
    `import type { Plugin } from ${JSON.stringify(require.resolve('esbuild').replace(/main\.js$/, 'main'))};\n` +
      `import { testIdsPlugin } from ${JSON.stringify(resolve(__dirname, '../lib/esbuild/index'))};\n` +
      'export const plugins: Plugin[] = [testIdsPlugin()];\n',
  );
  const program = ts.createProgram([file], { strict: true, noEmit: true, types: [], module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, skipLibCheck: true });
  expect(ts.getPreEmitDiagnostics(program, program.getSourceFile(file)).map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'))).toEqual([]);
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

test('a module saved with a byte-order mark is the module the program read: its keyed stamp is proven and stripped', async () => {
  const app = harness();
  const view = join(app.dir, 'src', 'view.tsx');
  writeFileSync(view, `\uFEFF${readFileSync(view, 'utf8')}`);
  await app.start();
  const result = await app.load(view);
  expect(result?.contents).not.toContain('testIdProps');
  expect(result?.contents).toContain('<header>Board</header>');
});

test('PE_TESTIDS=on keeps the stamps and imports the runtime', async () => {
  // The lane is read once, when the build starts: the environment has to be in
  // place before the plugin is constructed, as it is in a real build.
  process.env.PE_TESTIDS = 'on';
  try {
    const app = harness();
    await app.start();
    const result = await app.load(join(app.dir, 'src', 'view.tsx'));
    expect(result?.contents).toContain("import { stampProps as __peStampProps } from '@playwright-elements/testids/stamp';");
    expect(result?.contents).toContain("{...__peStampProps('board.header')}");
    expect(result?.contents).toContain("{...__peStampProps('watchlist.row', rowId)}");
  } finally {
    delete process.env.PE_TESTIDS;
  }
});

test('a path declared once in JSX and once in code fails onStart in both lanes', async () => {
  // The adapter analysed JSX modules only, so a `stampId` call in a plain
  // module declared a path the build never compared with the JSX one.
  for (const lane of ['strip', 'keep'] as const) {
    const app = harness({ lane });
    writeFileSync(
      join(app.dir, 'src', 'code.ts'),
      "import { stampId } from '@playwright-elements/testids/stamp';\nexport const again = stampId('board.header');\n",
    );
    await expect(app.start(), lane).rejects.toThrow(/DUPLICATE_PATH/);
    await expect(app.start(), lane).rejects.toThrow(/code\.ts:\d+:\d+/);
  }
});

test('the generated registry is not a second declaration site, wherever it is written', async () => {
  for (const out of ['src/testIds/registry.generated.ts', 'src/gen/ids.ts']) {
    const app = harness();
    const cli = spawnSync(process.execPath, [resolve(__dirname, '../lib/cli/generate-registry.js'), 'generate', '--out', out], { cwd: app.dir, encoding: 'utf8' });
    expect(cli.status, cli.stderr).toBe(0);
    await expect(app.start(), out).resolves.toBeUndefined();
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

/** Writes a stand-in registry where the plugin looks for it by default. */
const writeRegistry = (app: Harness, text = 'export const ids = {};\n'): string => {
  const registry = join(app.dir, 'src', 'testIds', 'registry.generated.ts');
  mkdirSync(dirname(registry), { recursive: true });
  writeFileSync(registry, text);
  return registry;
};

test('a module that imports the registry is refused when esbuild follows a path to it from that module, with no location of its own: esbuild places it at the import', async () => {
  const app = harness();
  const registry = writeRegistry(app);
  const reads = join(app.dir, 'src', 'reads.ts');
  writeFileSync(reads, "export const before = 1;\nimport { ids } from './testIds/registry.generated';\n\nexport const header = ids.board.header;\n");
  const typeOnly = join(app.dir, 'src', 'types.ts');
  writeFileSync(typeOnly, "import type { ids } from './testIds/registry.generated';\nexport * from './testIds/registry.generated';\nexport type Ids = typeof ids;\n");
  const reexport = join(app.dir, 'src', 'reexport.ts');
  writeFileSync(reexport, "export * from './testIds/registry.generated';\n");
  await app.start();
  await expect(app.load(reads)).resolves.toBeDefined();
  await expect(app.load(typeOnly)).resolves.toBeDefined();
  await expect(app.load(reexport)).resolves.toBeDefined();
  const refusal =
    '[playwright-elements/testids] macro build failed: [MACRO_REGISTRY_IMPORT] esbuild bundles the generated registry through this import, from a module that imports it: it is a test artifact, and app code that imports it ships the module that reads test IDs to production. Import it from your tests instead';
  expect(() => app.resolve('./testIds/registry.generated', reads)).toThrow(refusal);
  expect(() => app.resolve('./testIds/registry.generated.ts', reads)).toThrow(refusal);
  // Named by where it resolves, not by how its text ends.
  expect(() => app.resolve('./testIds/registry.generated.ts/.', reads)).toThrow(refusal);
  // An `import type` counts, as in 2.0.1: the re-export beside it is what esbuild follows.
  expect(() => app.resolve('./testIds/registry.generated', typeOnly)).toThrow(refusal);
  // Not compared at resolution: another spelling, an alias, a bare path, and a module 2.0.1 did not refuse.
  // One of the first three bringing the registry in is the end-of-build refusal's case.
  expect(app.resolve('./testIds/registry.generated.js', reads)).toBeNull();
  expect(app.resolve('@/testIds/registry.generated', reads)).toBeNull();
  expect(app.resolve('testIds/registry.generated', reads)).toBeNull();
  expect(app.resolve('./testIds/registry.generated', reexport)).toBeNull();
  await expect(app.load(registry)).resolves.toBeDefined();
  // Each importer was refused at a path already: the end of the build adds nothing.
  expect(app.end()).toBeNull();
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

  // The rewrite means nothing unless the helper obeys the argument while the
  // environment says the opposite - that is the case this test used to miss:
  // the old assertion named the inert third argument and stayed green.
  const helper = require(resolve(__dirname, '..', 'lib', 'strippable.js')) as typeof import('../lib/strippable');
  expect(helper.TEST_IDS_ENABLED).toBe(true);
  const props = { id: 1, 'data-testid': 'x' };
  expect(Object.hasOwn(helper.omitTestIdAttribute(props), 'data-testid')).toBe(true);
  expect(Object.hasOwn(helper.omitTestIdAttribute(props, void 0, true), 'data-testid')).toBe(false);
  expect(Object.hasOwn(helper.omitTestIdAttribute(props, void 0, false), 'data-testid')).toBe(true);
});

test('the lane option decides for a build esbuild cannot label, and wins over the environment', async () => {
  // esbuild hands a plugin no `command`: `esbuild --serve` is the same build as
  // `esbuild`, so the default ("a build strips") would leave a dev bundle
  // without IDs and fail later at a locator. The option is the way out, and it
  // is also the strongest signal - it beats PE_TESTIDS in both directions.
  const forcedStrip = harness({ lane: 'strip' });
  process.env.PE_TESTIDS = 'on';
  try {
    await forcedStrip.start();
    const stripped = await forcedStrip.load(join(forcedStrip.dir, 'src', 'view.tsx'));
    expect(stripped?.contents).not.toContain('testIdProps');
    expect(stripped?.contents).not.toContain('stampProps');
    // The lane reaches the flag module too: the same decision, compiled in.
    const flag = forcedStrip.resolve('./flag', pathKey(__dirname, '..', 'lib', 'strippable.js'));
    expect(flag).toEqual({ path: pathKey(__dirname, '..', 'lib', 'flag.strip.js') });
  } finally {
    delete process.env.PE_TESTIDS;
  }

  const forcedKeep = harness({ lane: 'keep' });
  process.env.PE_TESTIDS = 'off';
  try {
    await forcedKeep.start();
    const kept = await forcedKeep.load(join(forcedKeep.dir, 'src', 'view.tsx'));
    expect(kept?.contents).toContain('stampProps');
  } finally {
    delete process.env.PE_TESTIDS;
  }
});

test('the lane flag resolves to the constant of the lane, and only for this package', async () => {
  const strippable = pathKey(__dirname, '..', 'lib', 'strippable.js');
  // The stripping lane, then the E2E lane: the module `strippable` imports
  // becomes a constant, so no `process.env` read survives into the artifact.
  // `pathKey` on the expectations too: the adapter answers in the normalised
  // spelling, and on Windows `path.resolve` spells the same file differently.
  const stripping = harness();
  await stripping.start();
  expect(stripping.resolve('./flag', strippable)).toEqual({ path: pathKey(__dirname, '..', 'lib', 'flag.strip.js') });
  // A consumer module that happens to spell `./flag` keeps its own meaning.
  expect(stripping.resolve('./flag', join(stripping.dir, 'src', 'panel.tsx'))).toBeNull();
  expect(stripping.resolve('./stamp', strippable)).toBeNull();

  process.env.PE_TESTIDS = 'on';
  try {
    const keeping = harness();
    await keeping.start();
    expect(keeping.resolve('./flag', strippable)).toEqual({ path: pathKey(__dirname, '..', 'lib', 'flag.keep.js') });
  } finally {
    delete process.env.PE_TESTIDS;
  }
});

test('a real esbuild build: the E2E lane ships the values, the stripping lane ships nothing', async () => {
  const { build } = await import('esbuild');
  const bundle = async (app: Harness): Promise<string> => {
    const result = await build({
      absWorkingDir: app.dir,
      entryPoints: ['src/view.tsx'],
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'neutral',
      jsx: 'transform',
      jsxFactory: 'h',
      logLevel: 'silent',
      alias: { '@playwright-elements/testids/stamp': resolve(__dirname, '..', 'lib', 'stamp.js') },
      plugins: [testIdsPlugin()],
    });
    return result.outputFiles[0].text;
  };
  const app = harness();
  const stripped = await bundle(app);
  // The attribute name and the codec are absent from the artifact, not just the DOM.
  expect(stripped).not.toContain('pe1.');
  const on = harness();
  process.env.PE_TESTIDS = 'on';
  try {
    const kept = await bundle(on);
    expect(kept).toContain('pe1.');
  } finally {
    delete process.env.PE_TESTIDS;
  }
});

test('a real esbuild build fails on a diagnostic, with the coordinates in the error', async () => {
  const { build } = await import('esbuild');
  const app = harness();
  writeFileSync(join(app.dir, 'src', 'second.tsx'), "import { h } from './h';\n\nexport const second = () => <footer {...testIdProps('board.header')}>x</footer>;\n");
  await expect(
    build({
      absWorkingDir: app.dir,
      entryPoints: ['src/view.tsx'],
      bundle: true,
      write: false,
      format: 'esm',
      jsx: 'transform',
      jsxFactory: 'h',
      logLevel: 'silent',
      alias: { '@playwright-elements/testids/stamp': resolve(__dirname, '..', 'lib', 'stamp.js') },
      plugins: [testIdsPlugin()],
    }),
  ).rejects.toThrow(/view\.tsx:\d+:\d+ \[DUPLICATE_PATH\] the semantic path "board\.header" is declared more than once/);
});

test('the bundled tree carries the stamp props in the E2E lane and drops them in the strip lane', async () => {
  const { build } = await import('esbuild');
  const bundleToFile = async (app: Harness, name: string): Promise<string> => {
    const result = await build({
      absWorkingDir: app.dir,
      entryPoints: ['src/view.tsx'],
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'neutral',
      jsx: 'transform',
      jsxFactory: 'h',
      logLevel: 'silent',
      alias: { '@playwright-elements/testids/stamp': resolve(__dirname, '..', 'lib', 'stamp.js') },
      plugins: [testIdsPlugin()],
    });
    const file = join(app.dir, name);
    writeFileSync(file, result.outputFiles[0].text);
    return file;
  };
  const app = harness();
  const stripped = await import(/* @vite-ignore */ pathToFileURL(await bundleToFile(app, 'stripped.mjs')).href);
  expect(JSON.stringify(stripped.view('AAPL'))).not.toContain('data-testid');
  const on = harness();
  process.env.PE_TESTIDS = 'on';
  try {
    const kept = await import(/* @vite-ignore */ pathToFileURL(await bundleToFile(on, 'kept.mjs')).href);
    expect(JSON.stringify(kept.view('AAPL'))).toContain('data-testid');
    expect(JSON.stringify(kept.view('AAPL'))).toContain('pe1.watchlist.row@4:AAPL');
  } finally {
    delete process.env.PE_TESTIDS;
  }
});

test.describe('forward: a stamp on a component that passes it on', () => {
  const LINK = "import { h } from './h';\nexport const Link = (props: { href: string }) => <a href={props.href}>home</a>;\n";
  const NAV = "import { h } from './h';\nimport { Link } from './link';\nexport const nav = () => <Link href=\"/\" {...testIdProps('nav.home')} />;\n";
  const withNav = (app: Harness): void => {
    writeFileSync(join(app.dir, 'src', 'link.tsx'), LINK);
    writeFileSync(join(app.dir, 'src', 'nav.tsx'), NAV);
  };

  test('is refused undeclared, and declared it is removed or rewritten by the lane', async () => {
    const undeclared = harness();
    withNav(undeclared);
    await expect(undeclared.start()).rejects.toThrow(/nav\.tsx:3:\d+ \[MACRO_NON_DOM\]/);
    const strip = harness({ forward: ['./src/link#Link'] });
    withNav(strip);
    await strip.start();
    expect((await strip.load(join(strip.dir, 'src', 'nav.tsx')))?.contents).toContain('<Link href="/" />');
    const keep = harness({ forward: ['./src/link#Link'], lane: 'keep' });
    withNav(keep);
    await keep.start();
    expect((await keep.load(join(keep.dir, 'src', 'nav.tsx')))?.contents).toContain(`<Link href="/" {...__peStampProps('nav.home')} />`);
  });

  test('a malformed entry throws when the plugin is made; an unresolvable one fails onStart', async () => {
    expect(() => testIdsPlugin({ forward: ['./src/link'] })).toThrow(/the forward entry "\.\/src\/link" must name a module and one of its exports/);
    const app = harness({ forward: ['./src/lnik#Link'] });
    withNav(app);
    await expect(app.start()).rejects.toThrow(/forward \[UNRESOLVED_FORWARD\]/);
  });
});

test('a re-export, a dynamic import or a .js specifier of the registry builds, as 2.0.1 built it', async () => {
  for (const [name, source, specifier] of [
    ['reexport.ts', "export * from './testIds/registry.generated';\n", './testIds/registry.generated'],
    ['dynamic.ts', "export const load = () => import('./testIds/registry.generated');\n", './testIds/registry.generated'],
    ['extension.ts', "import { ids } from './testIds/registry.generated.js';\nexport const read = ids;\n", './testIds/registry.generated.js'],
  ] as const) {
    const app = harness();
    const registry = writeRegistry(app);
    writeFileSync(join(app.dir, 'src', name), source);
    await app.start();
    await expect(app.load(join(app.dir, 'src', name)), name).resolves.toBeDefined();
    expect(app.resolve(specifier, join(app.dir, 'src', name)), name).toBeNull();
    await expect(app.load(registry), name).resolves.toBeDefined();
  }
});

const bundleEntry = async (app: Harness, plugins: NonNullable<import('esbuild').BuildOptions['plugins']>, extra: Pick<import('esbuild').BuildOptions, 'tsconfigRaw'> = {}) => {
  const { build } = await import('esbuild');
  return build({ absWorkingDir: app.dir, entryPoints: ['src/entry.ts'], bundle: true, write: false, format: 'esm', platform: 'neutral', logLevel: 'silent', plugins, ...extra });
};

/** `file:line` of each registry refusal, where esbuild placed it; none when the build passed. Any other failure is thrown. */
const refusedAt = (bundle: Promise<unknown>): Promise<string[]> =>
  bundle.then(
    () => [],
    (failure: import('esbuild').BuildFailure) => {
      const refusals = failure.errors.filter((error) => error.text.includes('[MACRO_REGISTRY_IMPORT]'));
      if (!refusals.length) throw failure;
      return refusals.map((error) => `${error.location?.file.replace(/\\/g, '/')}:${error.location?.line}`);
    },
  );

test('one plugin instance in two builds judges each by its own options: the build that does not bundle refuses at load, whatever the other started with', async () => {
  const plugin = testIdsPlugin();
  const bundled = harness({}, { dir: harness().dir, plugin, bundle: true });
  const unbundled = harness({}, { dir: bundled.dir, plugin, bundle: false });
  writeRegistry(bundled);
  const reads = join(bundled.dir, 'src', 'reads.ts');
  writeFileSync(reads, "import { ids } from './testIds/registry.generated';\nexport const read = ids;\n");
  await unbundled.start();
  await bundled.start();
  await expect(unbundled.load(reads)).rejects.toThrow(/reads\.ts:1:1 \[MACRO_REGISTRY_IMPORT\] the generated registry is a test artifact/);
  await expect(bundled.load(reads)).resolves.toBeNull();
  expect(() => bundled.resolve('./testIds/registry.generated', reads)).toThrow('[MACRO_REGISTRY_IMPORT] esbuild bundles the generated registry through this import');
});

test('a build object without an end hook, as 2.0.1 typed one, gets 2.0.1\'s refusal when the module loads', async () => {
  const plugin = testIdsPlugin();
  const app = harness({}, { dir: harness().dir, plugin, bundle: true, withoutEnd: true });
  writeRegistry(app);
  const types = join(app.dir, 'src', 'types.ts');
  writeFileSync(types, "import type { ids } from './testIds/registry.generated';\nexport type Ids = typeof ids;\n");
  await app.start();
  await expect(app.load(types)).rejects.toThrow(/types\.ts:1:1 \[MACRO_REGISTRY_IMPORT\] the generated registry is a test artifact/);
});

test('a module that imports the registry, in a build whose end finds the registry bundled, fails there at its import; with the registry not bundled it builds', async () => {
  const app = harness();
  const registry = writeRegistry(app);
  const types = join(app.dir, 'src', 'types.ts');
  writeFileSync(types, "export const before = 1;\nimport type { ids } from './testIds/registry.generated';\nexport type Ids = typeof ids;\n");
  await app.start();
  await app.load(types);
  expect(app.end()).toBeNull();
  await app.start();
  await app.load(types);
  await app.load(registry);
  expect(app.end()).toEqual({
    errors: [
      {
        text: '[playwright-elements/testids] macro build failed: [MACRO_REGISTRY_IMPORT] esbuild bundled the generated registry, and this module imports it: it is a test artifact, and app code that imports it ships the module that reads test IDs to production. Import it from your tests instead',
        location: { file: 'src/types.ts', line: 2, column: 0 },
      },
    ],
  });
});

test('a build that bundles the registry fails on each module that imports it, whatever path brought the registry in, at that import, as 2.0.1 refused it', async () => {
  const typeImport = "import type { ids } from './testIds/registry.generated';\n";
  // The modules under src/ each build writes.
  const forms: Record<string, Record<string, string>> = {
    'a .js specifier': { 'entry.ts': `${typeImport}export * from './testIds/registry.generated.js';\nexport type Ids = typeof ids;\n` },
    'a .js side-effect import': { 'entry.ts': "import { type ids } from './testIds/registry.generated';\nimport './testIds/registry.generated.js';\nexport type Ids = typeof ids;\n" },
    'a paths alias': { 'entry.ts': `${typeImport}export * from '@/testIds/registry.generated';\nexport type Ids = typeof ids;\n` },
    'a baseUrl path': { 'entry.ts': `${typeImport}export * from 'testIds/registry.generated';\nexport type Ids = typeof ids;\n` },
    'another module': { 'entry.ts': `${typeImport}export * from './other';\nexport type Ids = typeof ids;\n`, 'other.ts': "export * from '@/testIds/registry.generated';\n" },
    'no other path': { 'entry.ts': `${typeImport}export type Ids = typeof ids;\nexport const read = 1;\n` },
  };
  const seen: Record<string, string[]> = {};
  for (const [form, files] of Object.entries(forms)) {
    const app = harness();
    writeRegistry(app, "export const ids = { marker: 'REGISTRY_MARKER' };\n");
    const tsconfig = join(app.dir, 'tsconfig.json');
    const config = JSON.parse(readFileSync(tsconfig, 'utf8'));
    writeFileSync(tsconfig, JSON.stringify({ ...config, compilerOptions: { ...config.compilerOptions, baseUrl: 'src', paths: { '@/*': ['*'] } } }));
    for (const [name, text] of Object.entries(files)) writeFileSync(join(app.dir, 'src', name), text);
    seen[form] = await refusedAt(bundleEntry(app, [testIdsPlugin()]));
  }
  expect(seen).toEqual({
    'a .js specifier': ['src/entry.ts:1'],
    'a .js side-effect import': ['src/entry.ts:1'],
    'a paths alias': ['src/entry.ts:1'],
    'a baseUrl path': ['src/entry.ts:1'],
    'another module': ['src/entry.ts:1'],
    'no other path': [],
  });
});

test('a real esbuild build refuses each module that imports the registry, whichever module brought the registry in first', async () => {
  for (const order of [['./b', './c'], ['./c', './b']]) {
    const app = harness();
    writeRegistry(app, "export const ids = { marker: 'REGISTRY_MARKER' };\n");
    writeFileSync(join(app.dir, 'src', 'b.ts'), "export * from './testIds/registry.generated';\n");
    writeFileSync(join(app.dir, 'src', 'c.ts'), "import './c2';\n");
    writeFileSync(join(app.dir, 'src', 'c2.ts'), "import './d';\n");
    writeFileSync(join(app.dir, 'src', 'd.ts'), "import { ids } from './testIds/registry.generated';\nconsole.log(ids);\n");
    writeFileSync(join(app.dir, 'src', 'entry.ts'), order.map((path) => `export * from '${path}';\n`).join(''));
    expect(await refusedAt(bundleEntry(app, [testIdsPlugin()])), order.join(' ')).toEqual(['src/d.ts:1']);
  }
});

test('a real esbuild build that another module brings the registry into refuses a module whose import esbuild drops at that import, as 2.0.1 refused it, and no other', async () => {
  const app = harness();
  writeRegistry(app, "export const ids = { marker: 'REGISTRY_MARKER' };\n");
  writeFileSync(join(app.dir, 'src', 'a.ts'), "import { ids } from './testIds/registry.generated';\nexport type Ids = typeof ids;\nexport const read = 1;\n");
  writeFileSync(join(app.dir, 'src', 'b.ts'), "export * from './testIds/registry.generated';\n");
  writeFileSync(join(app.dir, 'src', 'entry.ts'), "export * from './a';\nexport * from './b';\n");
  // b has no import of the registry, so 2.0.1 did not refuse it either.
  expect(await refusedAt(bundleEntry(app, [testIdsPlugin()]))).toEqual(['src/a.ts:1']);
  writeFileSync(join(app.dir, 'src', 'entry.ts'), "export * from './a';\n");
  expect((await bundleEntry(app, [testIdsPlugin()])).outputFiles[0].text).not.toContain('REGISTRY_MARKER');
});

test('a plugin reused for a later build judges that build by its own modules', async () => {
  const app = harness();
  writeRegistry(app, "export const ids = { marker: 'REGISTRY_MARKER' };\n");
  const plugin = testIdsPlugin();
  writeFileSync(join(app.dir, 'src', 'entry.ts'), "import { ids } from './testIds/registry.generated';\nconsole.log(ids);\n");
  expect(await refusedAt(bundleEntry(app, [plugin]))).toEqual(['src/entry.ts:1']);
  writeFileSync(join(app.dir, 'src', 'entry.ts'), "export * from './testIds/registry.generated';\n");
  expect((await bundleEntry(app, [plugin])).outputFiles[0].text).toContain('REGISTRY_MARKER');
});

test('a real esbuild build keeps or drops an import by the compiler options esbuild reads, tsconfigRaw included', async () => {
  const app = harness();
  writeRegistry(app, "export const ids = { marker: 'REGISTRY_MARKER' };\nconsole.log('REGISTRY_MARKER');\n");
  writeFileSync(join(app.dir, 'src', 'entry.ts'), "import { type ids } from './testIds/registry.generated';\nexport type Ids = typeof ids;\nexport const read = 1;\n");
  const verbatim = { tsconfigRaw: { compilerOptions: { verbatimModuleSyntax: true } } };
  expect((await bundleEntry(app, [], verbatim)).outputFiles[0].text).toContain('REGISTRY_MARKER');
  expect(await refusedAt(bundleEntry(app, [testIdsPlugin()], verbatim))).toEqual(['src/entry.ts:1']);
  expect((await bundleEntry(app, [testIdsPlugin()])).outputFiles[0].text).not.toContain('REGISTRY_MARKER');
});

test('a real esbuild build fails exactly when a relative import esbuild keeps brings the registry in, under either verbatimModuleSyntax', async () => {
  const { build } = await import('esbuild');
  const forms: Record<string, string> = {
    value: "import { ids } from './testIds/registry.generated';\nexport const read = ids;\n",
    'js-extension': "import { ids } from './testIds/registry.generated.js';\nexport const read = ids;\n",
    'side-effect': "import './testIds/registry.generated';\nexport const read = 1;\n",
    reexport: "export * from './testIds/registry.generated';\n",
    dynamic: "export const load = () => import('./testIds/registry.generated');\n",
    'import-type': "import type { ids } from './testIds/registry.generated';\nexport type Ids = typeof ids;\nexport const read = 1;\n",
    'export-type': "export type { ids } from './testIds/registry.generated';\nexport const read = 1;\n",
    'inline-type': "import { type ids } from './testIds/registry.generated';\nexport type Ids = typeof ids;\nexport const read = 1;\n",
    'value-as-type': "import { ids } from './testIds/registry.generated';\nexport type Ids = typeof ids;\nexport const read = 1;\n",
  };
  const seen: Record<string, { shipped: boolean; named: boolean }> = {};
  for (const [setting, verbatim] of [['default', false], ['verbatim', true]] as const) {
    for (const [form, source] of Object.entries(forms)) {
      const app = harness();
      writeRegistry(app, "export const ids = { marker: 'REGISTRY_MARKER' };\nconsole.log('REGISTRY_MARKER');\n");
      const tsconfig = join(app.dir, 'tsconfig.json');
      const project = JSON.parse(readFileSync(tsconfig, 'utf8')) as { compilerOptions: Record<string, unknown> };
      writeFileSync(tsconfig, JSON.stringify({ ...project, compilerOptions: { ...project.compilerOptions, verbatimModuleSyntax: verbatim } }));
      writeFileSync(join(app.dir, 'src', 'entry.ts'), source);
      const bundle = (plugins: Parameters<typeof build>[0]['plugins']) =>
        build({ absWorkingDir: app.dir, entryPoints: ['src/entry.ts'], bundle: true, write: false, format: 'esm', platform: 'neutral', logLevel: 'silent', plugins });
      // Without the plugin, the bundle itself says whether the registry ships.
      const shipped = (await bundle([])).outputFiles[0].text.includes('REGISTRY_MARKER');
      const at = await refusedAt(bundle([testIdsPlugin()]));
      seen[`${setting} ${form}`] = { shipped, named: at.join() === 'src/entry.ts:1' };
    }
  }
  // Refused: a relative import 2.0.1 refused too, and only when the bundle carries the registry.
  // Built: what 2.0.1 built (another route to the registry), and an import the compiler erases.
  const refused = { shipped: true, named: true };
  const builtAs201 = { shipped: true, named: false };
  const erased = { shipped: false, named: false };
  expect(seen).toEqual({
    'default value': refused,
    'default js-extension': builtAs201,
    'default side-effect': refused,
    'default reexport': builtAs201,
    'default dynamic': builtAs201,
    'default import-type': erased,
    'default export-type': erased,
    'default inline-type': erased,
    'default value-as-type': erased,
    'verbatim value': refused,
    'verbatim js-extension': builtAs201,
    'verbatim side-effect': refused,
    'verbatim reexport': builtAs201,
    'verbatim dynamic': builtAs201,
    'verbatim import-type': erased,
    'verbatim export-type': erased,
    'verbatim inline-type': refused,
    'verbatim value-as-type': refused,
  });
});

test('a real esbuild build places the refusal at the path esbuild followed, never at an import it dropped', async () => {
  // Line 1 is erased under esbuild's default semantics; line 2 brings the registry in.
  const sources: Record<string, string> = {
    'another spelling': "import { type ids } from './testIds/registry.generated';\nimport './testIds/registry.generated.ts';\nexport type Ids = typeof ids;\n",
    'the same spelling': "import { type ids } from './testIds/registry.generated';\nimport './testIds/registry.generated';\nexport type Ids = typeof ids;\n",
    're-export': "import { type ids } from './testIds/registry.generated';\nexport { ids as shipped } from './testIds/registry.generated';\nexport type Ids = typeof ids;\n",
    'import type, then a re-export': "import type { ids } from './testIds/registry.generated';\nexport * from './testIds/registry.generated';\nexport type Ids = typeof ids;\n",
  };
  const seen: Record<string, { shipped: boolean; at: string[] }> = {};
  for (const [name, source] of Object.entries(sources)) {
    const app = harness();
    writeRegistry(app, "export const ids = { marker: 'REGISTRY_MARKER' };\nconsole.log('REGISTRY_MARKER');\n");
    writeFileSync(join(app.dir, 'src', 'entry.ts'), source);
    seen[name] = {
      shipped: (await bundleEntry(app, [])).outputFiles[0].text.includes('REGISTRY_MARKER'),
      at: await refusedAt(bundleEntry(app, [testIdsPlugin()])),
    };
  }
  const followed = { shipped: true, at: ['src/entry.ts:2'] };
  expect(seen).toEqual({ 'another spelling': followed, 'the same spelling': followed, 're-export': followed, 'import type, then a re-export': followed });
});

test('in a module the plugin rewrote, the refusal is placed at the line of the path esbuild followed, in either lane', async () => {
  const rewritten = [
    "import type { ids } from './testIds/registry.generated';",
    "import { h } from './h';",
    'export const View = () => (',
    '  <header',
    "    {...testIdProps('board.title')}",
    '  >Board</header>',
    ');',
    "export { ids as shipped } from './testIds/registry.generated';",
    'export type Ids = typeof ids;',
    '',
  ].join('\n');
  const seen: Record<string, string[]> = {};
  for (const lane of ['strip', 'keep'] as const) {
    const app = harness();
    writeRegistry(app, "export const ids = { marker: 'REGISTRY_MARKER' };\n");
    writeFileSync(join(app.dir, 'src', 'rewritten.tsx'), rewritten);
    writeFileSync(join(app.dir, 'src', 'entry.ts'), "export * from './rewritten';\n");
    seen[lane] = await refusedAt(bundleEntry(app, [testIdsPlugin({ lane })]));
  }
  // The strip lane removes the stamp and its line break; the keep lane adds the runtime import.
  expect(seen).toEqual({ strip: ['src/rewritten.tsx:8'], keep: ['src/rewritten.tsx:8'] });
});

test('where esbuild may not hand the plugin the path, a module that imports the registry is refused when it loads, as 2.0.1 refused it', async () => {
  const { build } = await import('esbuild');
  // Resolves every relative path itself, so esbuild never asks a later plugin.
  const resolver = {
    name: 'relative-resolver',
    setup(on: import('esbuild').PluginBuild) {
      on.onResolve({ filter: /^\./ }, (args) => ({ path: resolve(args.resolveDir, /\.ts$/.test(args.path) ? args.path : `${args.path}.ts`) }));
    },
  };
  const inert = { name: 'inert', setup() {} };
  const settings: Record<string, (app: Harness) => Promise<unknown>> = {
    'not bundling': (app) => build({ absWorkingDir: app.dir, entryPoints: ['src/entry.ts'], bundle: false, write: false, logLevel: 'silent', plugins: [testIdsPlugin()] }),
    'a resolver first': (app) => bundleEntry(app, [resolver, testIdsPlugin()]),
    'another plugin first': (app) => bundleEntry(app, [inert, testIdsPlugin()]),
  };
  const sources: Record<string, string> = {
    value: "import { ids } from './testIds/registry.generated';\nexport const read = ids;\n",
    'import type': "import type { ids } from './testIds/registry.generated';\nexport type Ids = typeof ids;\nexport const read = 1;\n",
    none: 'export const read = 1;\n',
  };
  const seen: Record<string, string> = {};
  for (const [setting, run] of Object.entries(settings)) {
    for (const [form, source] of Object.entries(sources)) {
      const app = harness();
      writeRegistry(app, "export const ids = { marker: 'REGISTRY_MARKER' };\n");
      writeFileSync(join(app.dir, 'src', 'entry.ts'), source);
      seen[`${setting}: ${form}`] = await run(app).then(
        () => 'built',
        (failure: import('esbuild').BuildFailure) => {
          const [error] = failure.errors;
          const at = /([\w.]+:\d+:\d+) \[MACRO_REGISTRY_IMPORT\] the generated registry is a test artifact/.exec(error.text);
          if (!at) throw failure;
          return `refused at ${at[1]}`;
        },
      );
    }
  }
  const asIn201 = { value: 'refused at entry.ts:1:1', 'import type': 'refused at entry.ts:1:1', none: 'built' };
  expect(seen).toEqual(
    Object.fromEntries(Object.keys(settings).flatMap((setting) => Object.entries(asIn201).map(([form, outcome]) => [`${setting}: ${form}`, outcome]))),
  );
});

test('the registry module loads like any other when no relative import brought it in (a computed import(), a glob), as in 2.0.1', async () => {
  const app = harness();
  const registry = writeRegistry(app);
  await app.start();
  await expect(app.load(registry)).resolves.toBeDefined();
});
