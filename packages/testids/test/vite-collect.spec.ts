/**
 * Project shapes the analysis has to survive, measured against `lib/` where the
 * adapter ships.
 *
 * `buildStart` decides the analysed set from three inputs - the Vite entries, the
 * tsconfig and the syntactic import closure - and each of them has a fallback no
 * browser fixture reaches: a project without a tsconfig, a tsconfig that does not
 * parse, a solution-style root config that only references projects, an entry
 * that is a library path instead of an HTML script, and an HTML entry with no
 * module script at all.
 *
 * The oracle is `buildEnd`: it reports every module Vite really built that the
 * analysis never read. A fallback that silently analyses nothing therefore fails
 * here by name, which is exactly the failure a consumer would hit.
 */

import { test, expect } from '@playwright/test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { testIdsPlugin } from '../lib/vite/index';

const dirs: string[] = [];

const project = (files: Record<string, string>): string => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-collect-'));
  dirs.push(dir);
  for (const [file, content] of Object.entries(files)) {
    const full = join(dir, file);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }
  return dir;
};

test.afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const STAMPED = `import { testIdProps } from '@playwright-elements/testids';
export const Hero = () => <h1 {...testIdProps('app-hero')}>Ready</h1>;
`;

const HTML = '<!doctype html><html><body><div id="root"></div><script type="module" src="/src/App.tsx"></script></body></html>';

const TS_CONFIG = JSON.stringify({
  compilerOptions: { jsx: 'preserve', module: 'esnext', moduleResolution: 'bundler', allowJs: true },
  include: ['src'],
});

/**
 * Runs `buildStart` for a project shape, then `buildEnd` with the modules Vite
 * would have built. Resolves only when every one of them was analysed.
 */
const analyse = async (
  dir: string,
  graph: readonly string[],
  config: Record<string, unknown> = {},
): Promise<void> => {
  const plugin = testIdsPlugin({ strip: 'strict' });
  plugin.configResolved({ root: dir, command: 'build', ...config });
  const context = {
    error(message: string): never {
      throw new Error(message);
    },
  };
  await plugin.buildStart.call(context);
  await plugin.buildEnd.call({
    error: context.error,
    getModuleIds: () => graph.map((file) => join(dir, file)),
  });
};

test('an HTML entry with no tsconfig is analysed through the fallback', async () => {
  const dir = project({ 'index.html': HTML, 'src/App.tsx': STAMPED });
  await expect(analyse(dir, ['src/App.tsx'])).resolves.toBeUndefined();
});

test('a tsconfig that cannot be parsed falls back to the source tree', async () => {
  const dir = project({ 'index.html': HTML, 'src/App.tsx': STAMPED, 'tsconfig.json': '{ this is not json' });
  await expect(analyse(dir, ['src/App.tsx'])).resolves.toBeUndefined();
});

test('a solution-style tsconfig contributes the options of its references', async () => {
  const dir = project({
    'index.html': HTML,
    'tsconfig.json': JSON.stringify({ files: [], references: [{ path: './tsconfig.app.json' }] }),
    'tsconfig.app.json': JSON.stringify({
      compilerOptions: {
        jsx: 'preserve',
        module: 'esnext',
        moduleResolution: 'bundler',
        baseUrl: '.',
        paths: { '@/*': ['./src/*'] },
      },
      include: ['src'],
    }),
    // `@/ids` only resolves when the referenced project's `paths` were merged, and
    // the aliased module is only in the closure if it did.
    'src/App.tsx': `import { ids } from '@/ids';
import { testIdProps } from '@playwright-elements/testids';
export const Hero = () => <h1 {...testIdProps(ids.hero)}>Ready</h1>;
`,
    'src/ids.ts': "import { sid } from '@playwright-elements/testids';\nexport const ids = { hero: sid('app-hero') } as const;\n",
  });
  await expect(analyse(dir, ['src/App.tsx', 'src/ids.ts'])).resolves.toBeUndefined();
});

test('a library entry and a rollup input object both start the walk', async () => {
  const dir = project({
    'src/lib.ts': STAMPED,
    'src/other.ts': STAMPED.replace('app-hero', 'app-other'),
    'tsconfig.json': TS_CONFIG,
  });
  const config = { build: { lib: { entry: 'src/lib.ts' }, rollupOptions: { input: { other: 'src/other.ts' } } } };
  await expect(analyse(dir, ['src/lib.ts', 'src/other.ts'], config)).resolves.toBeUndefined();
});

test('an HTML entry without a module script falls back to the source tree', async () => {
  const dir = project({
    'index.html': '<!doctype html><html><body>static</body></html>',
    'src/App.tsx': STAMPED,
    'tsconfig.json': TS_CONFIG,
  });
  await expect(analyse(dir, ['src/App.tsx'])).resolves.toBeUndefined();
});

test('a module the walk never saw is reported by name', async () => {
  const dir = project({
    'index.html': HTML,
    'src/App.tsx': STAMPED,
    // On disk and in the bundle, but neither an entry nor imported by one.
    'src/extra.ts': "export const extra = 'app-extra';\n",
    'tsconfig.json': JSON.stringify({ compilerOptions: { jsx: 'preserve' }, include: ['src/App.tsx'] }),
  });
  // The graph is the Vite truth: a file the walk never saw must fail by name.
  await expect(analyse(dir, ['src/App.tsx', 'src/extra.ts'])).rejects.toThrow(/UNANALYZED_MODULE.*extra\.ts/s);
});

test.describe('HTML entry scan reads HTML as HTML', () => {
  const RAW = "export const Unused = () => <div data-testid=\"unused-marker\">unused</div>;\n";

  test('a commented-out module script is not an entry', async () => {
    const dir = project({
      'index.html':
        '<!doctype html><html><body><div id="root"></div>' +
        '<!-- <script type="module" src="/src/unused.tsx"></script> -->' +
        '<script type="module" src="/src/App.tsx"></script></body></html>',
      'src/App.tsx': STAMPED,
      // Not imported by the app and named only in the comment: the raw
      // attribute in it must never reach the analysis.
      'src/unused.tsx': RAW,
      'tsconfig.json': TS_CONFIG,
    });
    await expect(analyse(dir, ['src/App.tsx'])).resolves.toBeUndefined();
  });

  test('text inside a quoted attribute value is not a src attribute', async () => {
    const dir = project({
      'index.html':
        '<!doctype html><html><body><div id="root"></div>' +
        `<script type="module" data-note='src="/src/unused.tsx"' src="/src/App.tsx"></script></body></html>`,
      'src/App.tsx': STAMPED,
      'src/unused.tsx': RAW,
      'tsconfig.json': TS_CONFIG,
    });
    await expect(analyse(dir, ['src/App.tsx'])).resolves.toBeUndefined();
  });

  test('a query on the script src resolves to the file Vite bundles', async () => {
    const dir = project({
      'index.html': '<!doctype html><html><body><div id="root"></div><script type="module" src="/extra/main.tsx?v=1"></script></body></html>',
      // Outside tsconfig include, but Vite builds it: the walk must see it.
      'extra/main.tsx': "import { Hero } from '../src/App';\nexport const Main = Hero;\n",
      'src/App.tsx': STAMPED,
      'tsconfig.json': JSON.stringify({ compilerOptions: { jsx: 'preserve', module: 'esnext', moduleResolution: 'bundler' }, include: ['src'] }),
    });
    // buildEnd compares module ids with the query stripped, like Vite's ids.
    await expect(analyse(dir, ['extra/main.tsx', 'src/App.tsx'])).resolves.toBeUndefined();
  });

  test('a module script inside a raw-text element (textarea) is text, not a tag', async () => {
    const dir = project({
      'index.html':
        '<!doctype html><html><body><div id="root"></div>' +
        '<textarea><script type="module" src="/src/unused.tsx"></script></textarea>' +
        '<script type="module" src="/src/App.tsx"></script></body></html>',
      'src/App.tsx': STAMPED,
      // Named only inside the textarea sample: no page bundles it, so its raw
      // attribute must never reach the analysis.
      'src/unused.tsx': RAW,
      'tsconfig.json': TS_CONFIG,
    });
    await expect(analyse(dir, ['src/App.tsx'])).resolves.toBeUndefined();
  });

  test('an inline module script\'s static imports join the graph (even outside tsconfig include)', async () => {
    const dir = project({
      'index.html':
        '<!doctype html><html><body><div id="root"></div>' +
        '<script type="module" src="/src/App.tsx"></script>' +
        '<script type="module">import "/extra/side.ts";</script></body></html>',
      'src/App.tsx': STAMPED,
      // Outside tsconfig include, reached only through the inline module: Vite
      // bundles it, so the walk must read it — not report it by name.
      'extra/side.ts': "export const side = 'side-ran';\n",
      'tsconfig.json': JSON.stringify({ compilerOptions: { jsx: 'preserve', module: 'esnext', moduleResolution: 'bundler' }, include: ['src'] }),
    });
    await expect(analyse(dir, ['src/App.tsx', 'extra/side.ts'])).resolves.toBeUndefined();
  });

  test('an inline module script inside a comment or a textarea contributes nothing', async () => {
    const dir = project({
      'index.html':
        '<!doctype html><html><body><div id="root"></div>' +
        '<!-- <script type="module">import "/src/unused.tsx";</script> -->' +
        '<textarea><script type="module">import "/src/unused2.tsx";</script></textarea>' +
        '<script type="module" src="/src/App.tsx"></script></body></html>',
      'src/App.tsx': STAMPED,
      'src/unused.tsx': RAW,
      'src/unused2.tsx': RAW,
      'tsconfig.json': TS_CONFIG,
    });
    await expect(analyse(dir, ['src/App.tsx'])).resolves.toBeUndefined();
  });

  test('controls: relative src per page, root-relative against root, uppercase and unquoted, data-src ignored', async () => {
    const dir = project({
      'index.html': HTML,
      'admin/index.html':
        '<!doctype html><html><body><div id="root"></div><SCRIPT TYPE="module" SRC=./main.tsx></SCRIPT><script type="module" data-src="/src/never.tsx"></script></body></html>',
      'src/App.tsx': STAMPED,
      'admin/main.tsx': "import { Hero } from '../src/App';\nexport const Admin = Hero;\n",
      'src/never.tsx': RAW,
      'tsconfig.json': TS_CONFIG,
    });
    const config = { build: { rollupOptions: { input: { main: 'index.html', admin: 'admin/index.html' } } } };
    await expect(analyse(dir, ['src/App.tsx', 'admin/main.tsx'], config)).resolves.toBeUndefined();
  });
});
