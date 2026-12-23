/**
 * `withTestIds` and its loader without Next.js: how the config is extended,
 * which lane it picks, what the analysis caches, and what the loader does with
 * a cached, a changed and an unknown module. `adapter-next.spec.ts` builds the
 * same thing with Next.js itself.
 */

import { test, expect } from '@playwright/test';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { connect, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import ts from 'typescript';
import { withTestIds, type NextConfigLike, type WebpackConfigLike } from '../lib/next/index';
import testIdsLoader = require('../lib/next/loader');
import { readTransformCache, writeJsonAtomic } from '../lib/next/cache';
import { createDevProject } from '../lib/next/dev';
import { analyzeMacroProject } from '../lib/vite/project';
import { pathKey } from '../lib/vite/paths';

const PKG_ROOT = resolve(__dirname, '..');
const BUILD = 'phase-production-build';
const DEV = 'phase-development-server';

const dirs: string[] = [];

test.afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  // Each test is its own build.
  delete process.env.PE_TESTIDS_NEXT_BUILD;
});

/** A project with a tsconfig and the given sources, rooted in a real path. */
const project = (files: Record<string, string>): string => {
  // The native call, as the adapter's: it expands a Windows 8.3 name (RUNNER~1) the JS one keeps.
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'pe-next-config-')));
  dirs.push(dir);
  writeFileSync(
    join(dir, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', jsx: 'react-jsx', strict: true, noEmit: true, types: [] },
      include: ['**/*.ts', '**/*.tsx'],
    }),
  );
  writeFileSync(join(dir, 'globals.d.ts'), 'declare function testIdProps(path: string, key?: string): Record<string, string>;\n');
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
};

const PAGE = "export const Page = () => <main {...testIdProps('home.main')}>x</main>;\n";

type Rule = { condition?: unknown; loaders: { loader: string; options: Record<string, unknown> }[] };

const ours = (rules: Record<string, unknown>, glob: string): Rule[] => rules[glob] as Rule[];

test.describe('withTestIds extends the config it is given', () => {
  test('its rules come first under each glob, and every rule the project had survives, in its own form', async () => {
    const root = project({ 'page.tsx': PAGE });
    const legacy = ['legacy-loader'];
    const browserOnly = { condition: 'browser', loaders: ['browser-loader'] };
    const config = await withTestIds(
      {
        turbopack: {
          root,
          rules: { '*.svg': { loaders: ['@svgr/webpack'], as: '*.js' }, '*.tsx': { loaders: ['tsx-loader'] }, '*.ts': [browserOnly], '*.js': legacy },
        },
      },
      { root },
    )(BUILD, {});
    const rules = config.turbopack!.rules!;
    expect(Object.keys(rules)).toEqual(['*.tsx', '*.ts', '*.jsx', '*.js', '*.mts', '*.cts', '*.mjs', '*.cjs', '*.svg']);
    expect(config.turbopack!.root).toBe(root);
    expect(ours(rules, '*.tsx')[0].condition).toEqual({ not: 'foreign' });
    expect(ours(rules, '*.tsx')[1]).toEqual({ loaders: ['tsx-loader'] });
    expect(ours(rules, '*.ts')[1]).toBe(browserOnly);
    expect(ours(rules, '*.js').map((rule) => rule.loaders[0].options?.kind ?? rule.loaders[0])).toEqual(['module', 'flag', 'legacy-loader']);
    expect(ours(rules, '*.js')[2]).toEqual({ loaders: legacy });
    expect(rules['*.svg']).toEqual({ loaders: ['@svgr/webpack'], as: '*.js' });
  });

  test('the webpack hook runs the project hook first and appends both rules, so its loader runs before the project pre-loaders', async () => {
    const root = project({ 'page.tsx': PAGE });
    const seen: unknown[] = [];
    const config = await withTestIds(
      {
        webpack: (webpack: WebpackConfigLike, context: unknown) => {
          seen.push(context);
          webpack.module!.rules!.push({ test: /\.svg$/ });
          return webpack;
        },
      },
      { root },
    )(BUILD, {});
    const result = config.webpack!({ module: { rules: [{ test: /\.css$/ }] } }, { isServer: true });
    expect(seen).toEqual([{ isServer: true }]);
    const tests = result.module!.rules!.map((rule) => String((rule as { test: RegExp }).test));
    expect(tests).toEqual([String(/\.css$/), String(/\.svg$/), String(/\.[cm]?[jt]sx?$/), String(/[\\/]lib[\\/]flag\.js$/)]);
    const bare = await withTestIds({}, { root })(BUILD, {});
    expect((bare.webpack!({}, {} as never).module!.rules as { enforce: string }[]).map((rule) => rule.enforce)).toEqual(['pre', 'pre']);
  });

  test("names each webpack rule's loader by the package version too, so a persistent cache never serves what another version rewrote", async () => {
    const { version } = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8')) as { version: string };
    const config = await withTestIds({}, { root: project({ 'page.tsx': PAGE }) })(BUILD, {});
    const rules = config.webpack!({}, {} as never).module!.rules as { use: { ident: string }[] }[];
    expect(rules).toHaveLength(2);
    for (const rule of rules) expect(rule.use[0].ident).toMatch(new RegExp(`^playwright-elements-testids@${version.replace(/\./g, '\\.')}-[0-9a-f]{16}$`));
  });

  test('the package joins transpilePackages once, and a function config is awaited', async () => {
    const root = project({ 'page.tsx': PAGE });
    const config = await withTestIds(async () => ({ transpilePackages: ['@playwright-elements/testids', 'other'], reactStrictMode: true }), { root })(BUILD, {});
    expect(config.transpilePackages).toEqual(['@playwright-elements/testids', 'other']);
    expect(config.reactStrictMode).toBe(true);
  });

  test('a phase that compiles nothing gets the config back untouched, and nothing is analysed', async () => {
    const root = project({ 'page.tsx': "export const Page = () => <main {...testIdProps('Home')}>x</main>;\n" });
    const base: NextConfigLike & { reactStrictMode: boolean } = { reactStrictMode: true };
    expect(await withTestIds(base, { root })('phase-production-server', {})).toBe(base);
    await expect(withTestIds(base, { root })(BUILD, {})).rejects.toThrow(/page\.tsx:1:\d+ \[MACRO_INVALID_PATH\]/);
  });

  test('a malformed forward entry throws when the config is wrapped', () => {
    expect(() => withTestIds({}, { forward: ['next/link'] })).toThrow(/the forward entry "next\/link" must name a module and one of its exports/);
  });
});

test('the config it takes is typed by what it reads: a wrong type for one of those keys does not compile', () => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'pe-next-types-')));
  dirs.push(dir);
  const lib = JSON.stringify(resolve(__dirname, '../lib/next/index'));
  const sources: Record<string, string> = {
    'literal.ts': `import { withTestIds } from ${lib};\nexport default withTestIds({ distDir: 'out', reactStrictMode: true }, { forward: ['next/link#default'] });\n`,
    // An interface, as Next.js types NextConfig: no index signature to match.
    'interface.ts': `import { withTestIds } from ${lib};\ninterface Config { distDir?: string; turbopack?: { root?: string; rules?: Record<string, unknown> }; reactStrictMode?: boolean }\nconst config: Config = {};\nexport default withTestIds(config);\n`,
  };
  // One key the adapter reads per module, each of the wrong type.
  const wrong: Record<string, string> = { distDir: '42', transpilePackages: "'next'", turbopack: "{ rules: 'x' }", webpack: "'nope'" };
  for (const [key, value] of Object.entries(wrong)) {
    sources[`wrong-${key}.ts`] = `import { withTestIds } from ${lib};\nexport default withTestIds({ ${key}: ${value} });\n`;
  }
  for (const [name, text] of Object.entries(sources)) writeFileSync(join(dir, name), text);
  const program = ts.createProgram(
    Object.keys(sources).map((name) => join(dir, name)),
    { strict: true, noEmit: true, types: [], module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, skipLibCheck: true },
  );
  const errors = (name: string) => ts.getPreEmitDiagnostics(program, program.getSourceFile(join(dir, name)));
  expect(errors('literal.ts').map((d) => d.messageText)).toEqual([]);
  expect(errors('interface.ts').map((d) => d.messageText)).toEqual([]);
  for (const [key, value] of Object.entries(wrong)) {
    const text = sources[`wrong-${key}.ts`];
    const span = [text.indexOf(`${key}:`), text.indexOf(`${key}:`) + `${key}: ${value}`.length];
    // One error, reported on that key's entry.
    expect(errors(`wrong-${key}.ts`).map((d) => d.start! >= span[0] && d.start! < span[1]), key).toEqual([true]);
  }
});

test.describe('the lane', () => {
  const laneOf = async (phase: string, options: { lane?: 'strip' | 'keep' }, flag: string | undefined): Promise<unknown> => {
    const root = project({ 'page.tsx': PAGE });
    const before = process.env.PE_TESTIDS;
    if (flag === undefined) delete process.env.PE_TESTIDS;
    else process.env.PE_TESTIDS = flag;
    try {
      const config = await withTestIds({}, { root, ...options })(phase, {});
      return ours(config.turbopack!.rules!, '*.tsx')[0].loaders[0].options.strip;
    } finally {
      if (before === undefined) delete process.env.PE_TESTIDS;
      else process.env.PE_TESTIDS = before;
    }
  };

  test('next build strips and next dev keeps, PE_TESTIDS overrides both, lane overrides PE_TESTIDS', async () => {
    expect(await laneOf(BUILD, {}, undefined)).toBe(true);
    expect(await laneOf(DEV, {}, undefined)).toBe(false);
    expect(await laneOf(BUILD, {}, 'on')).toBe(false);
    expect(await laneOf(DEV, {}, 'off')).toBe(true);
    expect(await laneOf(BUILD, { lane: 'keep' }, 'off')).toBe(false);
    expect(await laneOf(DEV, { lane: 'strip' }, 'on')).toBe(true);
  });
});

test.describe('the analysis', () => {
  test('runs once per build and set of files: the same files reuse the cache, a changed file writes it again', async () => {
    const root = project({ 'page.tsx': PAGE });
    const cache = join(root, '.next', 'cache', 'playwright-elements-testids', 'strip.json');
    await withTestIds({}, { root })(BUILD, {});
    // Each write renames a new file over the cache, which gives it a new inode.
    const first = statSync(cache).ino;
    const written = readFileSync(cache, 'utf8');
    await withTestIds({}, { root })(BUILD, {});
    expect(statSync(cache).ino).toBe(first);
    writeFileSync(join(root, 'page.tsx'), PAGE.replace('home.main', 'home.body'));
    await withTestIds({}, { root })(BUILD, {});
    expect(readFileSync(cache, 'utf8')).not.toBe(written);
  });

  test('a new build analyses again: a key type a dependency changed between builds is caught', async () => {
    const row = "import type { RowId } from 'row-types';\nexport const Row = ({ rowId }: { rowId: RowId }) => <li {...testIdProps('a.row', rowId)}>x</li>;\n";
    const types = (key: string) => ({ 'node_modules/row-types/package.json': '{"name":"row-types","types":"index.d.ts"}', 'node_modules/row-types/index.d.ts': `export type RowId = ${key};\n` });
    const root = project({ 'row.tsx': row, ...types('string') });
    await withTestIds({}, { root })(BUILD, {});
    const bumped = types('number')['node_modules/row-types/index.d.ts'];
    writeFileSync(join(root, 'node_modules/row-types/index.d.ts'), bumped);
    delete process.env.PE_TESTIDS_NEXT_BUILD;
    await expect(withTestIds({}, { root })(BUILD, {})).rejects.toThrow(/row\.tsx:2:\d+ \[MACRO_KEY_TYPE\]/);
  });

  test('a build in a process that already built reuses the analysis only while the workspace lockfile and the compiler options are unchanged', async () => {
    const row = "import type { RowId } from 'row-types';\nexport const Row = ({ rowId }: { rowId: RowId }) => <li {...testIdProps('a.row', rowId)}>x</li>;\n";
    // A workspace: the lockfile is one level above the app.
    const workspace = project({
      'package-lock.json': '{"lockfileVersion":3,"packages":{"node_modules/row-types":{"version":"1.0.0"}}}\n',
      'node_modules/row-types/package.json': '{"name":"row-types","types":"index.d.ts"}',
      'node_modules/row-types/index.d.ts': 'export type RowId = string;\n',
      'app/row.tsx': row,
      'app/types/.keep': '',
      // A stray lockfile nearer the app does not hide the workspace's.
      'app/package-lock.json': '{"lockfileVersion":3,"packages":{}}\n',
    });
    const root = join(workspace, 'app');
    const tsconfig = { compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', jsx: 'react-jsx', strict: true, noEmit: true, types: [] }, include: ['**/*.ts', '**/*.tsx'] };
    writeFileSync(join(root, 'tsconfig.json'), JSON.stringify(tsconfig));
    writeFileSync(join(root, 'globals.d.ts'), readFileSync(join(workspace, 'globals.d.ts'), 'utf8'));
    await withTestIds({}, { root })(BUILD, {});
    // An install between two builds of one process: the mark is inherited, the lockfile is not the same.
    writeFileSync(join(workspace, 'node_modules/row-types/index.d.ts'), 'export type RowId = number;\n');
    writeFileSync(join(workspace, 'package-lock.json'), '{"lockfileVersion":3,"packages":{"node_modules/row-types":{"version":"2.0.0"}}}\n');
    await expect(withTestIds({}, { root })(BUILD, {})).rejects.toThrow(/row\.tsx:2:\d+ \[MACRO_KEY_TYPE\]/);
    writeFileSync(join(workspace, 'node_modules/row-types/index.d.ts'), 'export type RowId = string;\n');
    await withTestIds({}, { root })(BUILD, {});
    // Only the compiler options change: `paths` sends the import to a declaration the scan does not list.
    writeFileSync(join(root, 'types/local.d.ts'), 'export type RowId = number;\n');
    writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({ ...tsconfig, compilerOptions: { ...tsconfig.compilerOptions, paths: { 'row-types': ['./types/local.d.ts'] } } }));
    await expect(withTestIds({}, { root })(BUILD, {})).rejects.toThrow(/row\.tsx:2:\d+ \[MACRO_KEY_TYPE\]/);
  });

  test('leaves out what Next.js writes under its dist directory', async () => {
    // A generated file that repeats a path would be a DUPLICATE_PATH if it were read.
    const root = project({ 'page.tsx': PAGE, 'out/types/page.tsx': PAGE });
    await expect(withTestIds({ distDir: 'out' }, { root })(BUILD, {})).resolves.toBeDefined();
    await expect(withTestIds({}, { root })(BUILD, {})).rejects.toThrow(/DUPLICATE_PATH/);
  });
});

test.describe('the loader', () => {
  interface Call {
    error: Error | null;
    content?: string;
    map?: unknown;
  }

  const load = (resourcePath: string, source: string, options: Record<string, unknown>): Promise<Call> =>
    new Promise((settle) => {
      testIdsLoader.call(
        {
          resourcePath,
          getOptions: () => options as never,
          async: () => (error: Error | null, content?: string, map?: unknown) => settle({ error, content, map }),
        },
        source,
        'input-map',
      );
    });

  /** The codes a refusal names, or whether the module came back as it went in. */
  const outcome = (call: Call, code: string): string =>
    call.error ? [...call.error.message.matchAll(/\[([A-Z_]+)\]/g)].map((match) => match[1]).join(' ') : call.content === code ? 'built, unchanged' : 'built';

  /** A copy of the package's manifest and lib, as an install would place it. */
  const installed = (): string => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'pe-next-loader-')));
    dirs.push(dir);
    const pkg = join(dir, 'node_modules', '@playwright-elements', 'testids');
    mkdirSync(pkg, { recursive: true });
    cpSync(join(PKG_ROOT, 'package.json'), join(pkg, 'package.json'));
    cpSync(join(PKG_ROOT, 'lib'), join(pkg, 'lib'), { recursive: true });
    return pkg;
  };

  test("swaps this package's lane flag for the lane's constant and leaves any other flag.js alone", async () => {
    const pkg = installed();
    const flag = join(pkg, 'lib', 'flag.js');
    expect((await load(flag, 'original', { kind: 'flag', strip: true, version: '0.0.0' })).content).toBe(readFileSync(join(pkg, 'lib', 'flag.strip.js'), 'utf8'));
    expect((await load(flag, 'original', { kind: 'flag', strip: false, version: '0.0.0' })).content).toBe(readFileSync(join(pkg, 'lib', 'flag.keep.js'), 'utf8'));
    const other = join(dirname(dirname(pkg)), 'other', 'lib', 'flag.js');
    mkdirSync(dirname(other), { recursive: true });
    writeFileSync(join(dirname(dirname(other)), 'package.json'), '{"name":"other"}');
    expect(await load(other, 'original', { kind: 'flag', strip: true, version: '0.0.0' })).toEqual({ error: null, content: 'original', map: 'input-map' });
  });

  test('applies the cached result to the analysed text, and refuses a module that changed during a build', async () => {
    const root = project({ 'page.tsx': PAGE });
    const config = await withTestIds({}, { root })(BUILD, {});
    const options = ours(config.turbopack!.rules!, '*.tsx')[0].loaders[0].options;
    const page = join(root, 'page.tsx');
    const cached = await load(page, PAGE, options);
    expect(cached.error).toBeNull();
    expect(cached.content).toBe('export const Page = () => <main>x</main>;\n');
    const changed = await load(page, PAGE.replace('x</main>', 'y</main>'), options);
    expect(changed.error?.message).toContain('is not the text withTestIds analysed');
  });

  test('judges a module the analysis never read as one no tsconfig includes', async () => {
    const root = project({ 'page.tsx': PAGE });
    const config = await withTestIds({}, { root })(BUILD, {});
    const options = ours(config.turbopack!.rules!, '*.tsx')[0].loaders[0].options;
    const outside = join(dirname(root), 'outside.tsx');
    const stamped = await load(outside, "export const A = () => <b {...testIdProps('out.side')}>x</b>;\n", options);
    expect(stamped.error?.message).toMatch(/outside\.tsx:1:\d+ \[MACRO_OUT_OF_PROJECT\]/);
    const plain = await load(outside, 'export const A = 1;\n', options);
    expect(plain).toEqual({ error: null, content: 'export const A = 1;\n', map: 'input-map' });
  });

  test('passes a module under node_modules that no tsconfig lists through without asking the dev process, and judges one a tsconfig lists', async () => {
    const root = project({ 'page.tsx': PAGE });
    const template = join(root, 'node_modules', 'next', 'dist', 'esm', 'build', 'templates', 'app-page.js');
    mkdirSync(dirname(template), { recursive: true });
    writeFileSync(template, 'export const a = 1;\n');
    // An address no dev process wrote: a module that asked would fail.
    const options = { kind: 'module', strip: false, cache: join(root, 'none.json'), registry: '', forwarding: false, version: '0.0.0', server: join(root, 'none.server.json') };
    expect(await load(template, 'export const a = 1;\n', options)).toEqual({ error: null, content: 'export const a = 1;\n', map: 'input-map' });
    expect((await load(join(root, 'page.tsx'), PAGE, options)).error?.message).toMatch(/left no address in \S+none\.server\.json: restart next dev/);
    // One a tsconfig lists by name is the project's: a text other than the analysed one is refused.
    const listed = project({ 'page.tsx': PAGE, 'node_modules/acme/widget.ts': 'export const w = 1;\n' });
    const tsconfig = JSON.parse(readFileSync(join(listed, 'tsconfig.json'), 'utf8')) as Record<string, unknown>;
    writeFileSync(join(listed, 'tsconfig.json'), JSON.stringify({ ...tsconfig, files: ['node_modules/acme/widget.ts'] }));
    const built = ours((await withTestIds({}, { root: listed })(BUILD, {})).turbopack!.rules!, '*.ts')[0].loaders[0].options;
    const widget = join(listed, 'node_modules', 'acme', 'widget.ts');
    expect(await load(widget, 'export const w = 1;\n', built)).toEqual({ error: null, content: 'export const w = 1;\n', map: 'input-map' });
    expect((await load(widget, 'export const w = 2;\n', built)).error?.message).toMatch(/widget\.ts is not the text withTestIds analysed/);
    // In next dev that text goes to the dev process, here one that left no address.
    expect((await load(widget, 'export const w = 2;\n', { ...built, server: join(listed, 'none.server.json') })).error?.message).toMatch(/widget\.ts changed after next dev started/);
  });

  test('refuses a project module Turbopack named anew, and passes a renamed module under node_modules through as before', async () => {
    const root = project({ 'page.tsx': PAGE });
    const options = ours((await withTestIds({}, { root })(BUILD, {})).turbopack!.rules!, '*.tsx')[0].loaders[0].options;
    expect((await load(join(root, 'page.tsx.js'), PAGE, options)).error?.message).toMatch(/page\.tsx\.js is \S+page\.tsx named anew by Turbopack/);
    // Next.js's own templates are not `foreign` to Turbopack, so a project rule can rename them too.
    const template = join(root, 'node_modules', 'next', 'dist', 'esm', 'build', 'templates', 'app-page-runtime.js');
    mkdirSync(dirname(template), { recursive: true });
    writeFileSync(template, 'export const a = 1;\n');
    expect(await load(`${template}.mjs`, 'export const a = 1;\n', options)).toEqual({ error: null, content: 'export const a = 1;\n', map: 'input-map' });
  });

  test('holds the JSX of a .js module, which Next.js compiles, to a .jsx module\'s rules, and refuses a stamp there', async () => {
    const root = project({ 'page.tsx': PAGE, 'Link.tsx': 'export const Link = (props: Record<string, unknown>) => null;\n' });
    const options = ours((await withTestIds({}, { root, forward: ['./Link#Link'] })(BUILD, {})).turbopack!.rules!, '*.tsx')[0].loaders[0].options;
    const outside = (name: string) => join(dirname(root), `${root.split(/[\\/]/).pop()}-${name}`);
    const verdicts: Record<string, string> = {};
    const modules: Record<string, string> = {
      'stamp.js': "export const A = () => <b {...testIdProps('out.side')}>x</b>;\n",
      'forwarded.mjs': "import { Link } from './elsewhere/Link';\nexport const A = (rest) => <Link {...rest} />;\n",
      'host.cjs': 'exports.A = (rest) => <a {...rest} />;\n',
      'required.cjs': "const Link = require('./elsewhere/Link').Link;\nexports.A = (rest) => <Link {...rest} />;\n",
      'plain.js': 'export const a = 1 < 2;\n',
    };
    for (const [name, code] of Object.entries(modules)) verdicts[name] = outcome(await load(outside(name), code, options), code);
    expect(verdicts).toEqual({
      'stamp.js': 'MACRO_OUT_OF_PROJECT MACRO_SCRIPT_MODULE',
      'forwarded.mjs': 'UNSAFE_SPREAD',
      'host.cjs': 'UNSAFE_SPREAD',
      'required.cjs': 'UNSAFE_SPREAD',
      'plain.js': 'built, unchanged',
    });
  });

  test('a stamp in a .js module the project includes fails the build when the config is evaluated, and the helper is pinned there', async () => {
    const root = project({ 'page.tsx': PAGE });
    writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({ ...JSON.parse(readFileSync(join(root, 'tsconfig.json'), 'utf8')), compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', jsx: 'react-jsx', strict: true, noEmit: true, types: [], allowJs: true }, include: ['**/*.ts', '**/*.tsx', '**/*.js'] }));
    writeFileSync(join(root, 'Widget.js'), "export const Widget = () => <b {...testIdProps('w.root')}>x</b>;\n");
    await expect(withTestIds({}, { root })(BUILD, {})).rejects.toThrow(/Widget\.js:1:\d+ \[MACRO_SCRIPT_MODULE\] the stamp "w\.root" is declared in "Widget\.js"/);
    delete process.env.PE_TESTIDS_NEXT_BUILD;
    const helped = "import { omitTestIdAttribute } from '@playwright-elements/testids/strippable';\nexport const Widget = (rest) => <b {...omitTestIdAttribute(rest)}>x</b>;\n";
    writeFileSync(join(root, 'Widget.js'), helped);
    const options = ours((await withTestIds({}, { root })(BUILD, {})).turbopack!.rules!, '*.tsx')[0].loaders[0].options;
    expect((await load(join(root, 'Widget.js'), helped, options)).content).toContain('omitTestIdAttribute(rest, void 0, true)');
  });

  test("passes a module that imports the generated registry, whose own load is the refusal, and this package's own modules", async () => {
    const importer = "import { ids } from './src/testIds/registry.generated';\nexport const id = ids;\n";
    const root = project({ 'page.tsx': PAGE, 'reads-ids.ts': importer });
    const config = await withTestIds({}, { root })(BUILD, {});
    const options = ours(config.turbopack!.rules!, '*.ts')[0].loaders[0].options;
    expect(await load(join(root, 'reads-ids.ts'), importer, options)).toEqual({ error: null, content: importer, map: 'input-map' });
    const own = join(installed(), 'lib', 'strippable.js');
    expect(await load(own, 'module.exports = {};', options)).toEqual({ error: null, content: 'module.exports = {};', map: 'input-map' });
  });
});

test('a module that names the generated registry is never refused itself, however it names it: whether the registry ships is the bundler\'s call', async () => {
  // Whether each of these brings the registry in depends on the bundler and on verbatimModuleSyntax
  // (Turbopack keeps an inline type import under it, webpack drops it); the registry's load decides.
  const forms: Record<string, string> = {
    'alias.ts': "import { ids } from '@/src/testIds/registry.generated';\nexport const id = ids;\n",
    'extension.ts': "import { ids } from './src/testIds/registry.generated.js';\nexport const id = ids;\n",
    'reexport.ts': "export * from './src/testIds/registry.generated';\n",
    'dynamic.ts': "export const load = () => import('./src/testIds/registry.generated');\n",
    'required.ts': "declare const require: (id: string) => unknown;\nexport const ids = require('./src/testIds/registry.generated');\n",
    'equals.ts': "import registry = require('./src/testIds/registry.generated');\nexport const ids = registry.ids;\n",
    'inline-type.ts': "import { type ids } from './src/testIds/registry.generated';\nexport type Ids = typeof ids;\n",
    'value-as-type.ts': "import { ids } from './src/testIds/registry.generated';\nexport type Ids = typeof ids;\n",
    'type-only.ts': "import type { ids } from './src/testIds/registry.generated';\nexport type Ids = typeof ids;\n",
  };
  const root = project({ 'page.tsx': PAGE, 'src/testIds/registry.generated.ts': 'export const ids = {};\n', ...forms });
  writeFileSync(
    join(root, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', jsx: 'react-jsx', strict: true, noEmit: true, types: [], paths: { '@/*': ['./*'] } },
      include: ['**/*.ts', '**/*.tsx'],
    }),
  );
  const config = await withTestIds({}, { root })(BUILD, {});
  const options = ours(config.turbopack!.rules!, '*.ts')[0].loaders[0].options;
  // A module the analysis never read is passed the same way.
  const outside = join(dirname(root), `${root.split(/[\\/]/).pop()}-outside.ts`);
  const modules: [string, string][] = [
    ...Object.entries(forms).map(([name, source]): [string, string] => [join(root, name), source]),
    [outside, `import { ids } from './${root.split(/[\\/]/).pop()}/src/testIds/registry.generated.js';\nexport const id = ids;\n`],
  ];
  for (const [file, source] of modules) {
    const loaded = await new Promise<Error | null>((settle) =>
      testIdsLoader.call({ resourcePath: file, getOptions: () => options as never, async: () => (error: Error | null) => settle(error) }, source),
    );
    expect(loaded, file).toBeNull();
  }
});

test('the registry module is refused when the loader is handed it, however a module reached it', async () => {
  const root = project({ 'page.tsx': PAGE, 'src/testIds/registry.generated.ts': 'export const ids = {};\n' });
  const options = ours((await withTestIds({}, { root })(BUILD, {})).turbopack!.rules!, '*.ts')[0].loaders[0].options;
  const registry = join(root, 'src/testIds/registry.generated.ts');
  const loaded = await new Promise<Error | null>((settle) =>
    testIdsLoader.call({ resourcePath: registry, getOptions: () => options as never, async: () => (error: Error | null) => settle(error) }, 'export const ids = {};\n'),
  );
  expect(loaded?.message).toMatch(/registry\.generated\.ts:1:1 \[MACRO_REGISTRY_IMPORT\]/);
});

test('the registry option names the module refused: a registry written elsewhere is refused, and the default path is then an ordinary module', async () => {
  const root = project({ 'page.tsx': PAGE, 'src/gen/ids.ts': 'export const ids = {};\n', 'src/testIds/registry.generated.ts': 'export const ids = {};\n' });
  const options = ours((await withTestIds({}, { root, registry: 'src/gen/ids.ts' })(BUILD, {})).turbopack!.rules!, '*.ts')[0].loaders[0].options;
  const load = (file: string) =>
    new Promise<Error | null>((settle) =>
      testIdsLoader.call({ resourcePath: join(root, file), getOptions: () => options as never, async: () => (error: Error | null) => settle(error) }, 'export const ids = {};\n'),
    );
  expect((await load('src/gen/ids.ts'))?.message).toMatch(/gen[\\/]ids\.ts:1:1 \[MACRO_REGISTRY_IMPORT\]/);
  // What Turbopack makes of it when a rule (`as`) or an import (`turbopackAs`) renames it.
  expect((await load('src/gen/ids.ts.js'))?.message).toMatch(/gen[\\/]ids\.ts\.js:1:1 \[MACRO_REGISTRY_IMPORT\]/);
  expect((await load('src/gen/ids.ts.gen.js'))?.message).toMatch(/gen[\\/]ids\.ts\.gen\.js:1:1 \[MACRO_REGISTRY_IMPORT\]/);
  // The package version is part of every rule's options, by which Turbopack keeps a loader's output between builds.
  const { version } = JSON.parse(readFileSync(join(PKG_ROOT, 'package.json'), 'utf8')) as { version: string };
  const rules = (await withTestIds({}, { root, registry: 'src/gen/ids.ts' })(BUILD, {})).turbopack!.rules!;
  expect(ours(rules, '*.js').map((rule) => rule.loaders[0].options.version)).toEqual([version, version]);
  expect(await load('src/testIds/registry.generated.ts')).toBeNull();
  // Named without its extension, as an import names it: the module with `.ts` is the one refused.
  const bare = ours((await withTestIds({}, { root, registry: 'src/gen/ids' })(BUILD, {})).turbopack!.rules!, '*.ts')[0].loaders[0].options;
  const loaded = await new Promise<Error | null>((settle) =>
    testIdsLoader.call({ resourcePath: join(root, 'src/gen/ids.ts'), getOptions: () => bare as never, async: () => (error: Error | null) => settle(error) }, 'export const ids = {};\n'),
  );
  expect(loaded?.message).toMatch(/gen[\\/]ids\.ts:1:1 \[MACRO_REGISTRY_IMPORT\]/);
});

test('the registry guard compares canonical paths: the registry of a project opened through a symlink is refused by either path', async () => {
  const real = project({ 'page.tsx': PAGE, 'src/testIds/registry.generated.ts': 'export const ids = {};\n' });
  const link = `${real}-link`;
  symlinkSync(real, link, 'junction');
  dirs.push(link);
  const config = await withTestIds({}, { root: link })(BUILD, {});
  const options = ours(config.turbopack!.rules!, '*.ts')[0].loaders[0].options;
  for (const dir of [link, real]) {
    const loaded = await new Promise<Error | null>((settle) =>
      testIdsLoader.call(
        { resourcePath: join(dir, 'src', 'testIds', 'registry.generated.ts'), getOptions: () => options as never, async: () => (error: Error | null) => settle(error) },
        'export const ids = {};\n',
      ),
    );
    expect(loaded?.message, dir).toMatch(/registry\.generated\.ts:1:1 \[MACRO_REGISTRY_IMPORT\]/);
  }
});

test('a registry option without its extension is keyed by the real path of the module it names: through a symlinked directory it is refused by either path', async () => {
  const root = project({ 'page.tsx': PAGE, 'src/real/ids.ts': 'export const ids = {};\n' });
  symlinkSync(join(root, 'src', 'real'), join(root, 'src', 'gen'), 'junction');
  const config = await withTestIds({}, { root, registry: 'src/gen/ids' })(BUILD, {});
  const options = ours(config.turbopack!.rules!, '*.ts')[0].loaders[0].options;
  for (const dir of ['gen', 'real']) {
    const loaded = await new Promise<Error | null>((settle) =>
      testIdsLoader.call(
        { resourcePath: join(root, 'src', dir, 'ids.ts'), getOptions: () => options as never, async: () => (error: Error | null) => settle(error) },
        'export const ids = {};\n',
      ),
    );
    expect(loaded?.message, dir).toMatch(/ids\.ts:1:1 \[MACRO_REGISTRY_IMPORT\]/);
  }
});

test('the transform cache is read again whenever the file is replaced, at the same size and mtime too', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pe-transform-cache-')));
  dirs.push(dir);
  const file = join(dir, 'keep.json');
  const cache = (build: string) => ({ version: 1, build, key: 'k', files: {} });
  // A whole second, so every file below can be given exactly the same mtime.
  const second = Math.floor(Date.now() / 1000) - 60;
  const write = (build: string): void => {
    writeJsonAtomic(file, cache(build));
    utimesSync(file, second, second);
  };
  write('a');
  expect(readTransformCache(file)?.build).toBe('a');
  write('b');
  expect(statSync(file).size).toBe(Buffer.byteLength(JSON.stringify(cache('a'))));
  expect(readTransformCache(file)?.build).toBe('b');
  rmSync(file);
  expect(readTransformCache(file)).toBeUndefined();
  write('c');
  expect(readTransformCache(file)?.build).toBe('c');
});

/** True when nothing listens on the port any more. */
const portClosed = (port: number): Promise<boolean> =>
  new Promise((settle) => {
    const socket = connect(port, '127.0.0.1');
    socket.once('connect', () => {
      socket.destroy();
      settle(false);
    });
    socket.once('error', () => settle(true));
  });

test.describe('in next dev, an edited module goes to the process that evaluated the config', () => {
  interface Call {
    error: Error | null;
    content?: string;
  }

  const load = (resourcePath: string, source: string, options: Record<string, unknown>): Promise<Call> =>
    new Promise((settle) => {
      testIdsLoader.call(
        {
          resourcePath,
          getOptions: () => options as never,
          async: () => (error: Error | null, content?: string) => settle({ error, content }),
        },
        source,
      );
    });

  const ROW = "export const Row = ({ rowId }: { rowId: string }) => <li {...testIdProps('watchlist.row', rowId)}>x</li>;\n";

  const dev = async (files: Record<string, string>) => {
    const root = project(files);
    const config = await withTestIds({}, { root })(DEV, {});
    return { root, options: ours(config.turbopack!.rules!, '*.tsx')[0].loaders[0].options };
  };

  test('a keyed stamp in an edit is proven with the checker and rewritten for the keeping lane', async () => {
    const { root, options } = await dev({ 'page.tsx': PAGE, 'row.tsx': ROW });
    expect(options.server).toBe(join(root, '.next', 'cache', 'playwright-elements-testids', 'keep.server.json'));
    const edited = ROW.replace('watchlist.row', 'watchlist.item');
    writeFileSync(join(root, 'row.tsx'), edited);
    const result = await load(join(root, 'row.tsx'), edited, options);
    expect(result.error).toBeNull();
    expect(result.content).toContain("{...__peStampProps('watchlist.item', rowId)}");
  });

  test('an edit that breaks a rule of its own module, or of the project, is refused with the coordinates', async () => {
    const { root, options } = await dev({ 'page.tsx': PAGE, 'row.tsx': ROW });
    const numberKey = ROW.replace('rowId: string', 'rowId: number');
    writeFileSync(join(root, 'row.tsx'), numberKey);
    expect((await load(join(root, 'row.tsx'), numberKey, options)).error?.message).toMatch(/row\.tsx:1:\d+ \[MACRO_KEY_TYPE\]/);
    const duplicate = ROW.replace("'watchlist.row', rowId", "'home.main'");
    writeFileSync(join(root, 'row.tsx'), duplicate);
    expect((await load(join(root, 'row.tsx'), duplicate, options)).error?.message).toMatch(/\[DUPLICATE_PATH\]/);
  });

  test('a type a dependency changed on disk is read when its dependent is next edited', async () => {
    const row = "import type { RowId } from './row-id';\n" + ROW.replace('rowId: string', 'rowId: RowId');
    const { root, options } = await dev({ 'page.tsx': PAGE, 'row.tsx': row, 'row-id.ts': 'export type RowId = string;\n' });
    // An earlier edit: the dev process has read row-id.ts as it was.
    const page = PAGE.replace('x</main>', 'y</main>');
    writeFileSync(join(root, 'page.tsx'), page);
    expect((await load(join(root, 'page.tsx'), page, options)).error).toBeNull();
    writeFileSync(join(root, 'row-id.ts'), 'export type RowId = number;\n');
    const edited = `${row}// edited\n`;
    writeFileSync(join(root, 'row.tsx'), edited);
    expect((await load(join(root, 'row.tsx'), edited, options)).error?.message).toMatch(/row\.tsx:2:\d+ \[MACRO_KEY_TYPE\]/);
  });

  test('the text the loader hands over is the text judged and rewritten, even when the file on disk is already newer', async () => {
    const { root, options } = await dev({ 'page.tsx': PAGE, 'row.tsx': ROW });
    const edited = ROW.replace('watchlist.row', 'watchlist.item');
    writeFileSync(join(root, 'row.tsx'), `// saved again\n${edited.replace('watchlist.item', 'watchlist.other')}`);
    const result = await load(join(root, 'row.tsx'), edited, options);
    expect(result.error).toBeNull();
    expect(result.content).not.toContain('saved again');
    expect(result.content).toContain("export const Row = ({ rowId }: { rowId: string }) => <li {...__peStampProps('watchlist.item', rowId)}>x</li>;");
    // The next edit reads row.tsx from disk: it declares watchlist.other, not watchlist.item.
    const badge = "export const Badge = ({ id }: { id: string }) => <b {...testIdProps('watchlist.item', id)}>x</b>;\n";
    writeFileSync(join(root, 'badge.tsx'), badge);
    expect((await load(join(root, 'badge.tsx'), badge, options)).error).toBeNull();
  });

  test('a renamed module keeps its paths: the records of the old file are dropped, not counted as a duplicate', async () => {
    const { root, options } = await dev({ 'page.tsx': PAGE, 'row.tsx': ROW });
    renameSync(join(root, 'row.tsx'), join(root, 'result-row.tsx'));
    const result = await load(join(root, 'result-row.tsx'), ROW, options);
    expect(result.error).toBeNull();
    expect(result.content).toContain("{...__peStampProps('watchlist.row', rowId)}");
  });

  test('a module the cache served after an undone edit counts as it is on disk, not as it was last sent', async () => {
    const { root, options } = await dev({ 'page.tsx': PAGE, 'row.tsx': ROW });
    const moved = ROW.replace("'watchlist.row'", "'watchlist.line'");
    writeFileSync(join(root, 'row.tsx'), moved);
    expect((await load(join(root, 'row.tsx'), moved, options)).error).toBeNull();
    // Undone: the text the startup analysis cached, which the loader serves without asking.
    writeFileSync(join(root, 'row.tsx'), ROW);
    const badge = "export const Badge = ({ id }: { id: string }) => <b {...testIdProps('watchlist.line', id)}>x</b>;\n";
    writeFileSync(join(root, 'badge.tsx'), badge);
    expect((await load(join(root, 'badge.tsx'), badge, options)).error).toBeNull();
    const clash = badge.replace('watchlist.line', 'watchlist.row');
    writeFileSync(join(root, 'badge.tsx'), clash);
    expect((await load(join(root, 'badge.tsx'), clash, options)).error?.message).toMatch(/\[DUPLICATE_PATH\]/);
  });

  test('a deleted module frees its paths', async () => {
    const { root, options } = await dev({ 'page.tsx': PAGE, 'row.tsx': ROW });
    rmSync(join(root, 'row.tsx'));
    const taken = PAGE.replace("'home.main'", "'watchlist.row'");
    writeFileSync(join(root, 'page.tsx'), taken);
    expect((await load(join(root, 'page.tsx'), taken, options)).error).toBeNull();
  });

  test('a dependency edit that was then undone on disk no longer counts', async () => {
    const row = "import type { RowId } from './row-id';\n" + ROW.replace('rowId: string', 'rowId: RowId');
    const { root, options } = await dev({ 'page.tsx': PAGE, 'row.tsx': row, 'row-id.ts': 'export type RowId = string;\n' });
    const numeric = 'export type RowId = number;\n';
    writeFileSync(join(root, 'row-id.ts'), numeric);
    expect((await load(join(root, 'row-id.ts'), numeric, options)).error).toBeNull();
    // Undone: the loader serves the startup text from the cache and never asks.
    writeFileSync(join(root, 'row-id.ts'), 'export type RowId = string;\n');
    const edited = `${row}// edited\n`;
    writeFileSync(join(root, 'row.tsx'), edited);
    expect((await load(join(root, 'row.tsx'), edited, options)).error).toBeNull();
  });

  test('a module created after next dev started joins its subproject', async () => {
    const { root, options } = await dev({ 'page.tsx': PAGE });
    const created = "export const Badge = () => <b {...testIdProps('home.badge')}>x</b>;\n";
    writeFileSync(join(root, 'badge.tsx'), created);
    const result = await load(join(root, 'badge.tsx'), created, options);
    expect(result.error).toBeNull();
    expect(result.content).toContain("{...__peStampProps('home.badge')}");
  });

  test('when another process ran the startup analysis, an edit is still judged against every module', async () => {
    const root = project({ 'page.tsx': PAGE, 'row.tsx': ROW });
    // The build lane of this process wrote the analysis this dev evaluation reuses.
    await withTestIds({}, { root, lane: 'keep' })(BUILD, {});
    const config = await withTestIds({}, { root })(DEV, {});
    const options = ours(config.turbopack!.rules!, '*.tsx')[0].loaders[0].options;
    const duplicate = ROW.replace("'watchlist.row', rowId", "'home.main'");
    writeFileSync(join(root, 'row.tsx'), duplicate);
    expect((await load(join(root, 'row.tsx'), duplicate, options)).error?.message).toMatch(/\[DUPLICATE_PATH\]/);
  });

  test('a module the project does not include is judged as such, not rebuilt into the project', async () => {
    const { root, options } = await dev({ 'page.tsx': PAGE });
    const outside = join(dirname(root), `${root.split(/[\\/]/).pop()}-outside.tsx`);
    const stamped = "export const A = () => <b {...testIdProps('out.side')}>x</b>;\n";
    for (let attempt = 0; attempt < 2; attempt += 1) {
      expect((await load(outside, stamped, options)).error?.message).toMatch(/outside\.tsx:1:\d+ \[MACRO_OUT_OF_PROJECT\]/);
    }
  });

  test('a module the project does not include is refused an opaque spread on a tag it imports while forward names a forwarder, and served as before without one', async () => {
    const root = project({ 'page.tsx': PAGE, 'Link.tsx': 'export const Link = (props: Record<string, unknown>) => null;\n' });
    const outside = join(dirname(root), `${root.split(/[\\/]/).pop()}-outside.tsx`);
    const spread = "import { Link } from './elsewhere/Link';\nexport const A = (rest: object) => <Link {...rest} />;\n";
    const served = async (forward: string[]): Promise<Call> =>
      load(outside, spread, ours((await withTestIds({}, { root, forward })(DEV, {})).turbopack!.rules!, '*.tsx')[0].loaders[0].options);
    expect((await served(['./Link#Link'])).error?.message).toMatch(/outside\.tsx:2:\d+ \[UNSAFE_SPREAD\] Link is not a component this module declares and names only as a JSX tag or in a type/);
    expect(await served([])).toEqual({ error: null, content: spread });
  });

  test('a config evaluated again with another forward list is served with that list, and the server it replaces closes', async () => {
    const link = (name: string) => `export const ${name} = (props: Record<string, unknown>) => null;\n`;
    const root = project({ 'page.tsx': PAGE, 'LinkA.tsx': link('LinkA'), 'LinkB.tsx': link('LinkB') });
    const first = ours((await withTestIds({}, { root, forward: ['./LinkA#LinkA'] })(DEV, {})).turbopack!.rules!, '*.tsx')[0].loaders[0].options;
    const replaced = JSON.parse(readFileSync(first.server as string, 'utf8')) as { port: number };
    const second = ours((await withTestIds({}, { root, forward: ['./LinkB#LinkB'] })(DEV, {})).turbopack!.rules!, '*.tsx')[0].loaders[0].options;
    const edit = "import { LinkB } from './LinkB';\nexport const Nav = () => <LinkB {...testIdProps('nav.b')} />;\n";
    writeFileSync(join(root, 'nav.tsx'), edit);
    const result = await load(join(root, 'nav.tsx'), edit, second);
    expect(result.error).toBeNull();
    expect(result.content).toContain("__peStampProps('nav.b')");
    await expect.poll(() => portClosed(replaced.port), { timeout: 10_000 }).toBe(true);
  });

  test('a module saved after the startup analysis read it is read again by the first edit, not judged by the stamps it had', () => {
    const root = project({ 'a.tsx': "export const A = () => <main {...testIdProps('a.main')}>x</main>;\n", 'b.tsx': 'export const B = () => <p>b</p>;\n' });
    const seed = analyzeMacroProject(ts, root, '', []);
    writeFileSync(join(root, 'a.tsx'), "export const A = () => <main {...testIdProps('a.saved')}>x</main>;\n");
    const dev = createDevProject(ts, root, '', [], () => false, seed);
    const edit = "export const B = () => <p {...testIdProps('a.saved')}>b</p>;\n";
    writeFileSync(join(root, 'b.tsx'), edit);
    // Keyed as the server keys a loader's module.
    const judged = dev.judge(pathKey(join(root, 'b.tsx')), edit);
    expect(judged.entry).toBeDefined();
    expect(judged.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(['DUPLICATE_PATH']);
  });

  test('a module refused for an import that does not resolve is judged again with the same text, and passes once the file exists', () => {
    const root = project({ 'other.tsx': 'export const O = () => <p>o</p>;\n' });
    const dev = createDevProject(ts, root, '', [], () => false, analyzeMacroProject(ts, root, '', []));
    const page = "import type { RowId } from './row-id';\nexport const Row = ({ rowId }: { rowId: RowId }) => <li {...testIdProps('watchlist.row', rowId)}>x</li>;\n";
    writeFileSync(join(root, 'page.tsx'), page);
    const file = pathKey(join(root, 'page.tsx'));
    expect(dev.judge(file, page).diagnostics.map((diagnostic) => diagnostic.code)).toEqual(['MACRO_KEY_TYPE']);
    writeFileSync(join(root, 'row-id.ts'), 'export type RowId = string;\n');
    // webpack builds a module that failed again at each compilation, with the text it has.
    const again = dev.judge(file, page);
    expect(again.entry).toBeDefined();
    expect(again.diagnostics).toEqual([]);
  });

  test('the dev process reads what Next.js writes under its dist directory, as the build does, and judges none of it', () => {
    const root = project({});
    const tsconfig = JSON.parse(readFileSync(join(root, 'tsconfig.json'), 'utf8')) as { include: string[] };
    writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({ ...tsconfig, include: [...tsconfig.include, '.next/types/**/*.tsx'] }));
    // A declaration only the dist directory holds, beside a stamp that would be a DUPLICATE_PATH of the edit's if it were read as a module.
    mkdirSync(join(root, '.next', 'types'), { recursive: true });
    writeFileSync(join(root, '.next', 'types', 'row.tsx'), "declare global { type RowId = string }\nexport const r = <i {...testIdProps('watchlist.row')} />;\n");
    const page = "export const Row = ({ rowId }: { rowId: RowId }) => <li {...testIdProps('watchlist.row', rowId)}>x</li>;\n";
    writeFileSync(join(root, 'page.tsx'), page);
    const dist = `${pathKey(join(root, '.next'))}/`;
    const skip = (file: string): boolean => pathKey(file).startsWith(dist);
    const seed = analyzeMacroProject(ts, root, '', [], skip);
    expect(seed.diagnostics).toEqual([]);
    const dev = createDevProject(ts, root, '', [], skip, seed);
    const judged = dev.judge(pathKey(join(root, 'page.tsx')), page);
    expect(judged.entry).toBeDefined();
    expect(judged.diagnostics).toEqual([]);
  });

  test('two dist directories in one process get a server each, at the address each loader reads', async () => {
    const root = project({ 'page.tsx': PAGE });
    const loaders: Record<string, unknown>[] = [];
    for (const distDir of ['.next-a', '.next-b']) {
      const options = ours((await withTestIds({ distDir }, { root })(DEV, {})).turbopack!.rules!, '*.tsx')[0].loaders[0].options;
      expect(options.server).toBe(join(root, distDir, 'cache', 'playwright-elements-testids', 'keep.server.json'));
      loaders.push(options);
    }
    // An edit after both started: each loader has to reach a live server through its own address.
    const edited = PAGE.replace('home.main', 'home.edited');
    writeFileSync(join(root, 'page.tsx'), edited);
    for (const options of loaders) {
      const result = await load(join(root, 'page.tsx'), edited, options);
      expect(result.error, String(options.server)).toBeNull();
      expect(result.content, String(options.server)).toContain("__peStampProps('home.edited')");
    }
  });

  test('the same config evaluated again keeps its server', async () => {
    const root = project({ 'page.tsx': PAGE });
    const file = ours((await withTestIds({}, { root })(DEV, {})).turbopack!.rules!, '*.tsx')[0].loaders[0].options.server as string;
    const before = readFileSync(file, 'utf8');
    await withTestIds({}, { root })(DEV, {});
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  test('only the token holder is served: the address is private to the user, a request that does not open with the token is closed unread, and an oversized one is closed', async () => {
    const { root, options } = await dev({ 'page.tsx': PAGE });
    const address = options.server as string;
    expect(statSync(address).mode & 0o777).toBe(process.platform === 'win32' ? 0o666 : 0o600);
    const { port, token } = JSON.parse(readFileSync(address, 'utf8')) as { port: number; token: string };
    expect(JSON.parse(readFileSync(address, 'utf8'))).toEqual({ port, token: expect.stringMatching(/^[0-9a-f]{32}$/), answerWithinMs: 120_000 });
    const closedUnanswered = async (write: (socket: Socket) => Promise<void>): Promise<void> => {
      const socket = connect(port, '127.0.0.1');
      await once(socket, 'connect');
      const answer: Buffer[] = [];
      socket.on('data', (chunk: Buffer) => answer.push(chunk));
      socket.on('error', () => undefined);
      await write(socket);
      // The server's own check closes it, long before the 120 s idle close would.
      await expect.poll(() => socket.destroyed, { timeout: 10_000 }).toBe(true);
      expect(Buffer.concat(answer).toString()).toBe('');
    };
    await closedUnanswered(async (socket) => void socket.write('x'.repeat(token.length + 1)));
    await closedUnanswered(async (socket) => void socket.write(`${'0'.repeat(token.length)}\n{}`));
    const chunk = 'x'.repeat(1024 * 1024);
    await closedUnanswered(async (socket) => {
      socket.write(`${token}\n`);
      for (let written = 0; written <= 64 && !socket.destroyed; written += 1) {
        await new Promise<void>((next) => {
          if (socket.write(chunk)) return next();
          // Whichever comes first settles this write; the other listener goes with it.
          const settle = (): void => {
            socket.off('drain', settle);
            socket.off('close', settle);
            next();
          };
          socket.once('drain', settle);
          socket.once('close', settle);
        });
      }
    });
    // The token holder is still served, with an edit of 2 MiB: the cap is far above an edit's size.
    const edited = `${PAGE.replace('x</main>', 'y</main>')}\n// ${'x'.repeat(2 * 1024 * 1024)}\n`;
    writeFileSync(join(root, 'page.tsx'), edited);
    expect((await load(join(root, 'page.tsx'), edited, options)).error).toBeNull();
  });

  test('a dev process that cannot start fails the evaluation, and the next evaluation starts it', async () => {
    const root = project({ 'page.tsx': PAGE });
    const blocked = join(root, '.next', 'cache', 'playwright-elements-testids', 'keep.server.json');
    mkdirSync(join(blocked, 'in-the-way'), { recursive: true });
    await expect(withTestIds({}, { root })(DEV, {})).rejects.toThrow(/keep\.server\.json/);
    rmSync(blocked, { recursive: true });
    await expect(withTestIds({}, { root })(DEV, {})).resolves.toBeDefined();
    expect(JSON.parse(readFileSync(blocked, 'utf8'))).toMatchObject({ port: expect.any(Number) });
  });

  test('a dev process that takes the request and never answers is given up after the time its address states', async () => {
    const { root, options } = await dev({ 'page.tsx': PAGE });
    const silent = createServer({ allowHalfOpen: true }, (socket) => socket.resume());
    await new Promise<void>((ready) => silent.listen(0, '127.0.0.1', ready));
    try {
      const { port } = silent.address() as { port: number };
      writeFileSync(options.server as string, JSON.stringify({ port, token: 'any', answerWithinMs: 500 }));
      const edited = PAGE.replace('x</main>', 'y</main>');
      const started = Date.now();
      const result = await load(join(root, 'page.tsx'), edited, options);
      expect(result.error?.message).toMatch(/the next dev process did not answer for .*page\.tsx within 0\.5 s: restart next dev/);
      expect(Date.now() - started).toBeLessThan(10_000);
    } finally {
      silent.close();
    }
  });

  test('a dev process that answers JSON of another shape is told apart from an answer, and the loader says to restart next dev', async () => {
    const { root, options } = await dev({ 'page.tsx': PAGE });
    const edited = PAGE.replace('x</main>', 'y</main>');
    let answer = '';
    const answering = createServer({ allowHalfOpen: true }, (socket) => {
      socket.resume();
      socket.on('end', () => socket.end(answer));
    });
    await new Promise<void>((ready) => answering.listen(0, '127.0.0.1', ready));
    try {
      const { port } = answering.address() as { port: number };
      writeFileSync(options.server as string, JSON.stringify({ port, token: 'any', answerWithinMs: 5_000 }));
      const seen: Record<string, string> = {};
      for (const shape of ['null', '[]', '"text"', '{}', '{"code":null}', '{"code":null,"errors":{}}', '{"code":5,"errors":[]}', '{"code":null,"errors":[null]}', '{"code":null,"errors":[{"code":"X"}]}', '{"code":null,"errors":[],"map":null}']) {
        answer = shape;
        const { error, content } = await load(join(root, 'page.tsx'), edited, options);
        seen[shape] = error?.message.match(/answered .* for .*page\.tsx: restart next dev/)?.[0].split(' for ')[0] ?? `built: ${content === edited}`;
      }
      expect(seen).toEqual({
        null: 'answered "null"',
        '[]': 'answered "[]"',
        '"text"': 'answered "\\"text\\""',
        '{}': 'answered "{}"',
        '{"code":null}': 'answered "{\\"code\\":null}"',
        '{"code":null,"errors":{}}': 'answered "{\\"code\\":null,\\"errors\\":{}}"',
        '{"code":5,"errors":[]}': 'answered "{\\"code\\":5,\\"errors\\":[]}"',
        '{"code":null,"errors":[null]}': 'answered "{\\"code\\":null,\\"errors\\":[null]}"',
        '{"code":null,"errors":[{"code":"X"}]}': 'answered "{\\"code\\":null,\\"errors\\":[{\\"code\\":\\"X\\"}]}"',
        '{"code":null,"errors":[],"map":null}': 'built: true',
      });
    } finally {
      answering.close();
    }
  });

  test('without a reachable dev process the loader says to restart next dev', async () => {
    const { root, options } = await dev({ 'page.tsx': PAGE });
    const edited = PAGE.replace('x</main>', 'y</main>');
    const address = options.server as string;
    const { port } = JSON.parse(readFileSync(address, 'utf8')) as { port: number };
    writeFileSync(address, JSON.stringify({ port, token: 'not-the-token', answerWithinMs: 120_000 }));
    expect((await load(join(root, 'page.tsx'), edited, options)).error?.message).toMatch(/the next dev process answered "" for .*page\.tsx: restart next dev/);
    // An address of another shape, left by an older server or edited by hand, is no address.
    for (const shape of [
      `{"port":${port},"token":"not-the-token"}`,
      `{"port":${port},"token":"not-the-token","answerWithinMs":0}`,
      `{"port":${port},"token":"not-the-token","answerWithinMs":-1}`,
      `{"port":${port},"token":"not-the-token","answerWithinMs":1e999}`,
      `{"port":${port},"token":"not-the-token","answerWithinMs":3000000000}`,
      '{"port":0,"token":"not-the-token","answerWithinMs":120000}',
      '{"port":70000,"token":"not-the-token","answerWithinMs":120000}',
      `{"port":${port + 0.5},"token":"not-the-token","answerWithinMs":120000}`,
    ]) {
      writeFileSync(address, shape);
      expect((await load(join(root, 'page.tsx'), edited, options)).error?.message, shape).toMatch(/left no address in .*keep\.server\.json: restart next dev/);
    }
    rmSync(address);
    expect((await load(join(root, 'page.tsx'), edited, options)).error?.message).toMatch(/left no address in .*keep\.server\.json: restart next dev/);
  });
});
