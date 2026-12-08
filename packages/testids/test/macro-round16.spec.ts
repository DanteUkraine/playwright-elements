/**
 * Round-16 contract, repeated from a FRESH tarball.
 *
 * The proof that a DOM spread is clean has to hold at the CONSUMER's boundary,
 * not only inside one module: an exported object is reachable from every
 * importer, and a member is data only when it is an ordinary property read at a
 * static key. The strict lane has to read the value a call actually runs, so a
 * binding or a member that a reachable write replaces is not a proof.
 *
 * Each case runs the consumer pipeline - `tsc --noEmit`, `generate --macro`,
 * `check --macro`, a stripping build, the `PE_TESTIDS=on` build - and the
 * positives are opened in Chromium in both lanes.
 */

import { test, expect, chromium, type Browser } from '@playwright/test';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareToolchain } from './toolchain';

const PKG_ROOT = join(__dirname, '..');

/** The attribute composed at render time: no literal for an artifact scan. */
const RUNTIME_KEY = `['data', 'testid'].join(document.documentElement.dataset.separator ?? '-')`;

const VITE_CONFIG = [
  `import { defineConfig } from 'vite';`,
  `import react from '@vitejs/plugin-react';`,
  `import { testIdsPlugin } from '@playwright-elements/testids/vite';`,
  ``,
  `export default defineConfig({ plugins: [testIdsPlugin({ macro: true }), react()] });`,
  ``,
].join('\n');

const STRICT_CONFIG = [
  `import { defineConfig } from 'vite';`,
  `import react from '@vitejs/plugin-react';`,
  `import { testIdsPlugin } from '@playwright-elements/testids/vite';`,
  ``,
  `export default defineConfig({ plugins: [testIdsPlugin({ strip: 'strict' }), react()] });`,
  ``,
].join('\n');

const TSCONFIG = `${JSON.stringify(
  {
    compilerOptions: {
      target: 'ES2022',
      lib: ['ES2022', 'DOM', 'DOM.Iterable'],
      module: 'ESNext',
      moduleResolution: 'bundler',
      jsx: 'react-jsx',
      strict: true,
      skipLibCheck: true,
      noEmit: true,
    },
    include: ['src'],
  },
  null,
  2,
)}\n`;

const INDEX_HTML =
  '<!doctype html>\n<html>\n  <head><meta charset="utf-8" /><title>round16</title></head>\n  <body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body>\n</html>\n';

const MAIN_SOURCE = [
  `import { createRoot } from 'react-dom/client';`,
  `import App from './App';`,
  ``,
  `createRoot(document.getElementById('root')!).render(<App />);`,
  ``,
].join('\n');

const ENV_DTS = '/// <reference types="@playwright-elements/testids/macro" />\n';

const KEY_LINE = `const key = ${RUNTIME_KEY};`;
const HELPER_IMPORT = `import { omitTestIdAttribute } from '@playwright-elements/testids/strippable';`;

const macroApp = (setup: readonly string[], element: string): string =>
  [...setup, ``, `export default function App() {`, `  return ${element};`, `}`, ``].join('\n');

const serveDir = async (root: string): Promise<{ server: Server; port: number }> => {
  const server = createServer((request, response) => {
    const rel = request.url === '/' ? 'index.html' : (request.url ?? '').split('?')[0].replace(/^\//, '');
    const file = join(root, rel);
    if (!existsSync(file)) {
      response.statusCode = 404;
      response.end();
      return;
    }
    response.setHeader('content-type', file.endsWith('.js') ? 'text/javascript' : 'text/html');
    response.end(readFileSync(file));
  });
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
  return { server, port: (server.address() as { port: number }).port };
};

interface Lane {
  stamped: number;
  values: string[];
  text: string;
  errors: string[];
}

interface Module {
  /** The entry module, always written as `src/App.tsx`. */
  app: string;
  /** Any other module the case needs; dropped before the next case. */
  extra?: Record<string, string>;
}

let work = '';
let consumer = '';
let installed = '';
let browser: Browser;

const srcFile = (name: string): string => join(consumer, 'src', name);

const tsc = (): SpawnSyncReturns<string> =>
  spawnSync(process.execPath, [join(consumer, 'node_modules/typescript/bin/tsc'), '--noEmit', '-p', join(consumer, 'tsconfig.json')], {
    cwd: consumer,
    encoding: 'utf8',
    timeout: 120_000,
  });

const cli = (...args: string[]): SpawnSyncReturns<string> =>
  spawnSync(process.execPath, [join(installed, 'lib/cli/generate-registry.js'), ...args], {
    cwd: consumer,
    encoding: 'utf8',
    timeout: 120_000,
  });

const vite = (out: string, config: string, lane: { PE_TESTIDS?: string } = {}) => {
  const childEnv: NodeJS.ProcessEnv = { ...process.env, ...lane };
  if (!lane.PE_TESTIDS) delete childEnv.PE_TESTIDS;
  delete childEnv.NODE_ENV;
  const result = spawnSync(
    process.execPath,
    [join(consumer, 'node_modules/vite/bin/vite.js'), 'build', '--config', config, '--outDir', out, '--emptyOutDir'],
    { cwd: consumer, encoding: 'utf8', env: childEnv, timeout: 180_000 },
  );
  const spawnFailure = result.error ? `\nspawn failed: ${result.error.message}` : '';
  return { status: result.status ?? -1, output: (result.stderr ?? '') + (result.stdout ?? '') + spawnFailure };
};

const buildMacro = (out: string, lane: { PE_TESTIDS?: string } = {}) => vite(out, 'vite.config.ts', lane);
const buildStrict = (out: string, lane: { PE_TESTIDS?: string } = {}) => vite(out, 'vite.strict.config.ts', lane);

/** Writes one case: the entry module plus any extra module, dropping the rest. */
const writeCase = (module: string | Module): void => {
  const entry = typeof module === 'string' ? { app: module } : module;
  for (const name of readdirSync(join(consumer, 'src'))) {
    if (name === 'main.tsx' || name === 'vite-env.d.ts') continue;
    rmSync(srcFile(name), { recursive: true, force: true });
  }
  writeFileSync(srcFile('App.tsx'), entry.app);
  for (const [name, contents] of Object.entries(entry.extra ?? {})) writeFileSync(srcFile(name), contents);
};

const readLane = async (dir: string): Promise<Lane> => {
  const { server, port } = await serveDir(join(consumer, dir));
  const page = await browser.newPage();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  try {
    await page.goto(`http://127.0.0.1:${port}/`);
    await page.waitForFunction(() => (document.getElementById('root')?.childElementCount ?? 0) > 0, undefined, { timeout: 15_000 });
    const dom = await page.evaluate(() => ({
      stamped: document.querySelectorAll('[data-testid]').length,
      values: [...document.querySelectorAll('[data-testid]')].map((element) => element.getAttribute('data-testid')),
      text: (document.getElementById('root')?.textContent ?? '').trim(),
    }));
    return { ...dom, errors };
  } catch {
    const dom = await page
      .evaluate(() => ({
        stamped: document.querySelectorAll('[data-testid]').length,
        values: [...document.querySelectorAll('[data-testid]')].map((element) => element.getAttribute('data-testid')),
        text: (document.getElementById('root')?.textContent ?? '').trim(),
      }))
      .catch(() => ({ stamped: 0, values: [] as string[], text: '' }));
    return { ...dom, errors };
  } finally {
    await page.close();
    server.close();
  }
};

test.beforeAll(async () => {
  test.setTimeout(600_000);
  work = mkdtempSync(join(tmpdir(), 'pe-round16-'));
  const packs = join(work, 'pack');
  mkdirSync(packs, { recursive: true });
  const pack = spawnSync('npm', ['pack', '--pack-destination', packs], {
    cwd: PKG_ROOT,
    encoding: 'utf8',
    timeout: 120_000,
    shell: process.platform === 'win32',
    windowsHide: true,
  });
  expect(pack.status, `npm pack failed:\n${pack.stderr}${pack.stdout}`).toBe(0);
  const tarball = join(packs, readdirSync(packs).find((file) => file.endsWith('.tgz'))!);

  consumer = join(work, 'consumer');
  mkdirSync(consumer, { recursive: true });
  writeFileSync(join(consumer, 'package.json'), JSON.stringify({ name: 'round16-consumer', private: true, type: 'module' }));
  const install = spawnSync('npm', ['install', '--no-audit', '--no-fund', '--loglevel=error', tarball], {
    cwd: consumer,
    encoding: 'utf8',
    timeout: 300_000,
    shell: process.platform === 'win32',
    windowsHide: true,
  });
  expect(install.status, `npm install failed:\n${install.stderr}${install.stdout}`).toBe(0);
  installed = join(consumer, 'node_modules/@playwright-elements/testids');
  const manifest = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8')) as { name: string; version: string };
  expect(manifest.name).toBe('@playwright-elements/testids');
  expect(manifest.version).toBe('1.1.0-rc2');

  const kept = join(work, 'kept');
  mkdirSync(kept, { recursive: true });
  cpSync(installed, join(kept, 'named'), { recursive: true, dereference: true });
  rmSync(join(consumer, 'node_modules/@playwright-elements'), { recursive: true, force: true });
  cpSync(join(prepareToolchain(), 'node_modules'), join(consumer, 'node_modules'), { recursive: true });
  rmSync(installed, { recursive: true, force: true });
  cpSync(join(kept, 'named'), installed, { recursive: true, dereference: true });

  mkdirSync(join(consumer, 'src'), { recursive: true });
  writeFileSync(join(consumer, 'tsconfig.json'), TSCONFIG);
  writeFileSync(join(consumer, 'index.html'), INDEX_HTML);
  writeFileSync(join(consumer, 'vite.config.ts'), VITE_CONFIG);
  writeFileSync(join(consumer, 'vite.strict.config.ts'), STRICT_CONFIG);
  writeFileSync(join(consumer, 'src/main.tsx'), MAIN_SOURCE);
  writeFileSync(join(consumer, 'src/vite-env.d.ts'), ENV_DTS);

  browser = await chromium.launch();
});

test.afterAll(async () => {
  await browser?.close();
  if (work) rmSync(work, { recursive: true, force: true });
});

/** The refusal every unproven DOM spread must produce, in both entry points. */
const expectUnsafeSpread = (result: SpawnSyncReturns<string>, label: string): void => {
  const text = result.stderr + result.stdout;
  expect(result.status, `${label}: the CLI must refuse with exit 2:\n${text}`).toBe(2);
  expect(text, `${label}: the diagnostic is UNSAFE_SPREAD`).toContain('UNSAFE_SPREAD');
  expect(text, `${label}: the refusal carries coordinates`).toMatch(/src\/[A-Za-z0-9_.-]+:\d+:\d+/);
  expect(text, `${label}: the refusal offers the helper migration`).toContain('omitTestIdAttribute');
  expect(text, `${label}: the refusal offers the enumeration migration`).toContain('{...{ id: props.id }}');
};

interface MacroPair {
  label: string;
  /** The shape whose proof stops at the module boundary. */
  unsafe: string | Module;
  /** The same route through the explicit helper. */
  migrated: string | Module;
  text: string;
}

const MACRO_PAIRS: MacroPair[] = [
  {
    label: 'exported-object',
    unsafe: {
      app: [
        `import { props, View } from './view';`,
        ``,
        KEY_LINE,
        ``,
        `props[key] = 'exported-props';`,
        ``,
        `export default function App() {`,
        `  return <View />;`,
        `}`,
        ``,
      ].join('\n'),
      extra: {
        'view.tsx': [
          `export const props: Record<string, string> = { title: 'safe' };`,
          ``,
          `export const View = () => <main {...props} {...testIdProps('watchlist.root')}><h1>{props.title}</h1></main>;`,
          ``,
        ].join('\n'),
      },
    },
    migrated: {
      app: [
        `import { props, View } from './view';`,
        ``,
        KEY_LINE,
        ``,
        `props[key] = 'exported-props';`,
        ``,
        `export default function App() {`,
        `  return <View />;`,
        `}`,
        ``,
      ].join('\n'),
      extra: {
        'view.tsx': [
          HELPER_IMPORT,
          ``,
          `export const props: Record<string, string> = { title: 'safe' };`,
          ``,
          `export const View = () => <main {...omitTestIdAttribute(props)} {...testIdProps('watchlist.root')}><h1>{props.title}</h1></main>;`,
          ``,
        ].join('\n'),
      },
    },
    text: 'safe',
  },
  {
    label: 'update-expression',
    unsafe: macroApp(
      [KEY_LINE, `const props: Record<string, number> = { tabIndex: 0 };`, `props[key]++;`],
      `<main {...props} {...testIdProps('watchlist.root')}>Hello</main>`,
    ),
    migrated: macroApp(
      [HELPER_IMPORT, KEY_LINE, `const props: Record<string, number> = { tabIndex: 0 };`, `props[key]++;`],
      `<main {...omitTestIdAttribute(props)} {...testIdProps('watchlist.root')}>Hello</main>`,
    ),
    text: 'Hello',
  },
  {
    label: 'for-of-target',
    unsafe: macroApp(
      [KEY_LINE, `const props: Record<string, string> = { title: 'safe' };`, `for (props[key] of ['loop-target']) {}`],
      `<main {...props} {...testIdProps('watchlist.root')}><h1>{props.title}</h1></main>`,
    ),
    migrated: macroApp(
      [
        HELPER_IMPORT,
        KEY_LINE,
        `const props: Record<string, string> = { title: 'safe' };`,
        `for (props[key] of ['loop-target']) {}`,
      ],
      `<main {...omitTestIdAttribute(props)} {...testIdProps('watchlist.root')}><h1>{props.title}</h1></main>`,
    ),
    text: 'safe',
  },
  {
    label: 'getter-read',
    unsafe: macroApp(
      [
        KEY_LINE,
        `const props: Record<string, string> = {`,
        `  get title(): string {`,
        `    this[key] = 'getter-read';`,
        `    return 'safe';`,
        `  },`,
        `};`,
      ],
      `<main aria-label={props.title} {...props} {...testIdProps('watchlist.root')}><h1>{props.title}</h1></main>`,
    ),
    migrated: macroApp(
      [
        HELPER_IMPORT,
        KEY_LINE,
        `const props: Record<string, string> = {`,
        `  get title(): string {`,
        `    this[key] = 'getter-read';`,
        `    return 'safe';`,
        `  },`,
        `};`,
      ],
      `<main aria-label={props.title} {...omitTestIdAttribute(props)} {...testIdProps('watchlist.root')}><h1>{props.title}</h1></main>`,
    ),
    text: 'safe',
  },
];

for (const pair of MACRO_PAIRS) {
  test(`round 16 macro ${pair.label}: the proof does not survive the module boundary, and the helper does`, async () => {
    test.setTimeout(600_000);
    // 1. The shape that leaked in production.
    writeCase(pair.unsafe);
    expect(tsc().status, `${pair.label}: the unproven shape must still be valid TypeScript`).toBe(0);
    expectUnsafeSpread(cli('generate', '--macro', '--out', 'generated/registry.ts'), `${pair.label} generate`);
    expectUnsafeSpread(cli('check', '--macro', '--out', 'generated/registry.ts'), `${pair.label} check`);
    expect(buildMacro(`dist-${pair.label}-prod`).status, `${pair.label}: the production build must refuse`).not.toBe(0);
    expect(buildMacro(`dist-${pair.label}-e2e`, { PE_TESTIDS: 'on' }).status, `${pair.label}: the E2E build must refuse`).not.toBe(0);

    // 2. The same route through the explicit helper: both lanes build and the
    // browser shows the same business value with no attribute in production.
    writeCase(pair.migrated);
    expect(tsc().status, `${pair.label}: the migrated shape must be valid TypeScript`).toBe(0);
    expect(cli('generate', '--macro', '--out', 'generated/registry.ts').status, `${pair.label}: generate must accept the helper`).toBe(0);
    expect(cli('check', '--macro', '--out', 'generated/registry.ts').status, `${pair.label}: check must accept the helper`).toBe(0);
    const prod = buildMacro(`dist-${pair.label}-migrated-prod`);
    expect(prod.status, `${pair.label}: production build failed:\n${prod.output}`).toBe(0);
    const e2e = buildMacro(`dist-${pair.label}-migrated-e2e`, { PE_TESTIDS: 'on' });
    expect(e2e.status, `${pair.label}: E2E build failed:\n${e2e.output}`).toBe(0);
    const production = await readLane(`dist-${pair.label}-migrated-prod`);
    expect(production.errors, `${pair.label}: production page errors`).toEqual([]);
    expect(production.stamped, `${pair.label}: production carries no attribute`).toBe(0);
    expect(production.text, `${pair.label}: production renders the business value`).toContain(pair.text);
    const e2eLane = await readLane(`dist-${pair.label}-migrated-e2e`);
    expect(e2eLane.errors, `${pair.label}: E2E page errors`).toEqual([]);
    expect(e2eLane.values, `${pair.label}: the E2E lane keeps the stamp`).toEqual(['pe1.watchlist.root']);
    expect(e2eLane.text, `${pair.label}: both lanes render the same text`).toBe(production.text);
  });
}

test('round 16 macro: the clause export is refused too, and a private object with a plain read still ships', async () => {
  test.setTimeout(600_000);
  // `export { props }` names the same object out of the module.
  writeCase({
    app: macroApp(
      [KEY_LINE, `const props: Record<string, string> = { title: 'safe' };`, `export { props };`],
      `<main {...props} {...testIdProps('watchlist.root')}><h1>{props.title}</h1></main>`,
    ),
  });
  expect(tsc().status, 'the clause form is valid TypeScript').toBe(0);
  expectUnsafeSpread(cli('generate', '--macro', '--out', 'generated/registry.ts'), 'clause generate');
  expectUnsafeSpread(cli('check', '--macro', '--out', 'generated/registry.ts'), 'clause check');

  // The control: a module-private const whose only use is the spread plus a
  // plain property read still ships, with the same business behaviour.
  writeCase(
    macroApp(
      [KEY_LINE, `const props: Record<string, string> = { title: 'safe' };`],
      `<main {...props} {...testIdProps('watchlist.root')}><h1>{props.title}</h1></main>`,
    ),
  );
  expect(tsc().status, 'the private const is valid TypeScript').toBe(0);
  expect(cli('generate', '--macro', '--out', 'generated/registry.ts').status, 'private const generate').toBe(0);
  expect(cli('check', '--macro', '--out', 'generated/registry.ts').status, 'private const check').toBe(0);
  const prod = buildMacro('dist-private-prod');
  expect(prod.status, `private const production build failed:\n${prod.output}`).toBe(0);
  const e2e = buildMacro('dist-private-e2e', { PE_TESTIDS: 'on' });
  expect(e2e.status, `private const E2E build failed:\n${e2e.output}`).toBe(0);
  const production = await readLane('dist-private-prod');
  expect(production.errors, 'private const production page errors').toEqual([]);
  expect(production.stamped, 'private const production carries no attribute').toBe(0);
  expect(production.text, 'private const renders the business value').toBe('safe');
  const e2eLane = await readLane('dist-private-e2e');
  expect(e2eLane.errors, 'private const E2E page errors').toEqual([]);
  expect(e2eLane.values, 'private const keeps the stamp in E2E').toEqual(['pe1.watchlist.root']);
});

/** The strict pairs: a captured key whose safe order depends on an unprovable call. */
const STRICT_HEAD = [
  `import { defineTestId, testIdProps } from '@playwright-elements/testids';`,
  ``,
  `const retryId = defineTestId('app.retry', { type: 'factory' });`,
  ``,
].join('\n');

const strictApp = (body: readonly string[]): string =>
  [STRICT_HEAD, `export default function App() {`, ...body, `}`, ``].join('\n');

const STRICT_PAIRS: [string, string[]][] = [
  [
    'let-alias-reassigned',
    [
      `  function render() {`,
      `    return <h1 {...testIdProps(retryId(key))}>Ready</h1>;`,
      `  }`,
      `  let launch = () => <h1>Safe</h1>;`,
      `  launch = render;`,
      `  const view = launch();`,
      `  const key = 'w1';`,
      `  return view;`,
    ],
  ],
  [
    'bare-let-binding',
    [
      `  function render() {`,
      `    return <h1 {...testIdProps(retryId(key))}>Ready</h1>;`,
      `  }`,
      `  let launch: typeof render;`,
      `  launch = render;`,
      `  const view = launch();`,
      `  const key = 'w1';`,
      `  return view;`,
    ],
  ],
  [
    'alias-member-write',
    [
      `  function render() {`,
      `    return <h1 {...testIdProps(retryId(key))}>Ready</h1>;`,
      `  }`,
      `  const holder = { run: () => <h1>Safe</h1> };`,
      `  const alias = holder;`,
      `  alias.run = render;`,
      `  const view = holder.run();`,
      `  const key = 'w1';`,
      `  return view;`,
    ],
  ],
];

for (const [label, body] of STRICT_PAIRS) {
  test(`round 16 strict ${label}: production refuses the early call and the parameter form ships`, async () => {
    test.setTimeout(600_000);
    writeCase({ app: strictApp(body) });
    expect(tsc().status, `${label}: valid TypeScript`).toBe(0);
    const refusedBuild = buildStrict(`dist-strict-${label}-prod`);
    expect(refusedBuild.status, `${label}: production must refuse:\n${refusedBuild.output}`).not.toBe(0);
    expect(refusedBuild.output, `${label}: the diagnostic is SIDE_EFFECT`).toContain('SIDE_EFFECT');
    expect(refusedBuild.output, `${label}: the message names the migration`).toMatch(/pass the prepared key as a parameter/);
    expect(existsSync(join(consumer, `dist-strict-${label}-prod`)), `${label}: no artifact may be written`).toBe(false);

    writeCase({
      app: strictApp([
        `  function render(key: string) {`,
        `    if (!key.trim()) throw new Error('Invalid retry key');`,
        `    return <h1 {...testIdProps(retryId(key))}>Ready</h1>;`,
        `  }`,
        `  const launch = () => 'Safe';`,
        `  const note = launch();`,
        `  const key = 'w1';`,
        `  return <main title={note}>{render(key)}</main>;`,
      ]),
    });
    expect(tsc().status, `${label}: the migrated shape is valid TypeScript`).toBe(0);
    const prod = buildStrict(`dist-strict-${label}-migrated-prod`);
    expect(prod.status, `${label}: migrated production build failed:\n${prod.output}`).toBe(0);
    const e2e = buildStrict(`dist-strict-${label}-migrated-e2e`, { PE_TESTIDS: 'on' });
    expect(e2e.status, `${label}: migrated E2E build failed:\n${e2e.output}`).toBe(0);
    const production = await readLane(`dist-strict-${label}-migrated-prod`);
    expect(production.errors, `${label}: migrated production page errors`).toEqual([]);
    expect(production.stamped, `${label}: production carries no attribute`).toBe(0);
    expect(production.text, `${label}: production renders the closure`).toBe('Ready');
    const e2eLane = await readLane(`dist-strict-${label}-migrated-e2e`);
    expect(e2eLane.errors, `${label}: migrated E2E page errors`).toEqual([]);
    expect(e2eLane.values, `${label}: the E2E lane keeps the stamp`).toEqual(['app-retry-w1']);
    expect(e2eLane.text, `${label}: both lanes render the same text`).toBe(production.text);
  });
}

test('round 16 strict: the published RC1 shape with an uncalled write keeps shipping', async () => {
  test.setTimeout(600_000);
  // The exact scenario RC1 accepted and still runs correctly: `run` holds a safe
  // arrow, the closure is only assigned inside a function nobody calls, and the
  // stamp runs after the key is initialized.
  writeCase({
    app: strictApp([
      `  function render() {`,
      `    return <h1 {...testIdProps(retryId(key))}>Ready</h1>;`,
      `  }`,
      `  const holder = { run: () => <h1>Safe</h1> };`,
      `  function unused() { holder.run = render; }`,
      `  const view = holder.run();`,
      `  const key = 'w1';`,
      `  return <main>{view}{render()}</main>;`,
    ]),
  });
  expect(tsc().status, 'the RC1 shape is valid TypeScript').toBe(0);
  const prod = buildStrict('dist-strict-uncalled-prod');
  expect(prod.status, `the RC1 shape must build for production:\n${prod.output}`).toBe(0);
  const e2e = buildStrict('dist-strict-uncalled-e2e', { PE_TESTIDS: 'on' });
  expect(e2e.status, `the RC1 shape must build for E2E:\n${e2e.output}`).toBe(0);
  const production = await readLane('dist-strict-uncalled-prod');
  expect(production.errors, 'the RC1 shape has no production page errors').toEqual([]);
  expect(production.stamped, 'production carries no attribute').toBe(0);
  expect(production.text, 'production renders the safe member and the closure').toBe('SafeReady');
  const e2eLane = await readLane('dist-strict-uncalled-e2e');
  expect(e2eLane.errors, 'the RC1 shape has no E2E page errors').toEqual([]);
  expect(e2eLane.values, 'the E2E lane keeps the stamp').toEqual(['app-retry-w1']);
  expect(e2eLane.text, 'both lanes render the same text').toBe(production.text);
});
