/**
 * Round-15 contract, repeated from a FRESH tarball.
 *
 * The release candidate narrows what the build PROVES instead of guessing the
 * runtime value from the declaration's shape. Two lanes changed:
 *
 * - macro: a DOM spread is accepted only as an inline object literal with
 *   statically known keys, as a local `const` whose every use is a spread, or as
 *   `{...omitTestIdAttribute(props)}`. Everything else is `UNSAFE_SPREAD` with
 *   both migrations in the message - so a tuple's runtime width, a default that
 *   cannot run, the order of a getter's properties, a rest offset or a write
 *   inside a foreign call stop deciding whether the attribute ships.
 * - strict: a stamp inside a function that captures the key is only accepted
 *   when every earlier call provably runs a DIFFERENT function. A member some
 *   write replaces, `.bind()`, a branch and an alias make the target unprovable,
 *   and production refuses instead of shipping a page whose E2E lane throws.
 *
 * Every case runs the consumer pipeline - `tsc --noEmit`, `generate --macro`,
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
  '<!doctype html>\n<html>\n  <head><meta charset="utf-8" /><title>round15</title></head>\n  <body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body>\n</html>\n';

const MAIN_SOURCE = [
  `import { createRoot } from 'react-dom/client';`,
  `import App from './App';`,
  ``,
  `createRoot(document.getElementById('root')!).render(<App />);`,
  ``,
].join('\n');

const ENV_DTS = '/// <reference types="@playwright-elements/testids/macro" />\n';

const KEY_LINE = `const key = ${RUNTIME_KEY};`;
const PROPS_LINE = `const props: Record<string, string> = { title: 'safe' };`;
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

let work = '';
let consumer = '';
let installed = '';
let browser: Browser;

const appFile = (): string => join(consumer, 'src/App.tsx');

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

const write = (source: string): void => writeFileSync(appFile(), source);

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
  work = mkdtempSync(join(tmpdir(), 'pe-round15-'));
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
  writeFileSync(join(consumer, 'package.json'), JSON.stringify({ name: 'round15-consumer', private: true, type: 'module' }));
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

/**
 * The macro pairs: the shape this release does not prove, and the same route
 * with the explicit spread. Each entry names the marker the leak carried and the
 * title the migration must still show.
 */
const MACRO_PAIRS: [string, string, string][] = [
  [
    'tuple-width',
    `function decorate(target: Record<string, string> | number | undefined, extra?: number | Record<string, string>) {
  void extra;
  if (target && typeof target === 'object') target[WRITEKEY] = 'WRITE';
}
const args: [number?] = [0];
args.pop();
decorate(...args, props);`,
    'runtime-width',
  ],
  [
    'parameter-default',
    `function decorate({ target = props }: { target?: Record<string, string> }) {
  target[WRITEKEY] = 'WRITE';
}
decorate({});`,
    'caller-default',
  ],
  [
    'getter-before-property',
    `const holder = {
  get attrs(): Record<string, string> {
    return this.store;
  },
  store: props,
};
holder.attrs[WRITEKEY] = 'WRITE';`,
    'getter-order',
  ],
  [
    'class-field',
    `class Holder {
  attrs: Record<string, string> = props;
}
const holder = new Holder();
holder.attrs[WRITEKEY] = 'WRITE';`,
    'class-field',
  ],
  [
    'loop-write',
    `for (const item of [props]) {
  item[WRITEKEY] = 'WRITE';
}`,
    'loop-binding',
  ],
];

for (const [label, route, marker] of MACRO_PAIRS) {
  test(`round 15 macro ${label}: the unproven spread is refused and the helper form ships`, async () => {
    test.setTimeout(600_000);
    // 1. The shape that leaked: every command that used to pass now refuses.
    const unproven = route.replace(/WRITEKEY/g, 'key').replace(/WRITE/g, `${marker}-marker`);
    write(macroApp([KEY_LINE, PROPS_LINE, unproven], `<main {...props} {...testIdProps('watchlist.root')}><h1>{props.title}</h1></main>`));
    expect(tsc().status, 'the unproven shape must still be valid TypeScript').toBe(0);
    const generated = cli('generate', '--macro', '--out', 'generated/registry.ts');
    expect(generated.status, `generate must refuse ${label}:\n${generated.stdout}${generated.stderr}`).toBe(2);
    expect(generated.stderr + generated.stdout, 'the refusal names the spread diagnostic').toContain('UNSAFE_SPREAD');
    expect(generated.stderr + generated.stdout, 'the refusal carries coordinates').toMatch(/src\/App\.tsx:\d+:\d+/);
    expect(generated.stderr + generated.stdout, 'the refusal offers the helper migration').toContain('omitTestIdAttribute');
    expect(generated.stderr + generated.stdout, 'the refusal offers the enumeration migration').toContain('{...{ id: props.id }}');
    const checked = cli('check', '--macro', '--out', 'generated/registry.ts');
    expect(checked.status, `check must refuse ${label}:\n${checked.stdout}${checked.stderr}`).toBe(2);
    expect(buildMacro(`dist-${label}-prod`).status, `${label}: the production build must refuse`).not.toBe(0);
    expect(buildMacro(`dist-${label}-e2e`, { PE_TESTIDS: 'on' }).status, `${label}: the E2E build must refuse`).not.toBe(0);

    // 2. The same route through the explicit helper: both lanes build and the
    // browser shows the same business value, with no attribute in production.
    write(
      macroApp(
        // The migration keeps the route and writes a BUSINESS key, so the
        // element shows the same value it always did.
        [HELPER_IMPORT, KEY_LINE, PROPS_LINE, route.replace(/WRITEKEY/g, "'title'").replace(/WRITE/g, 'safe-update')],
        `<main {...omitTestIdAttribute(props)} {...testIdProps('watchlist.root')}><h1>{props.title}</h1></main>`,
      ),
    );
    expect(tsc().status, `${label}: the migrated shape must be valid TypeScript`).toBe(0);
    expect(cli('generate', '--macro', '--out', 'generated/registry.ts').status, `${label}: generate must accept the helper`).toBe(0);
    expect(cli('check', '--macro', '--out', 'generated/registry.ts').status, `${label}: check must accept the helper`).toBe(0);
    const prod = buildMacro(`dist-${label}-prod`);
    expect(prod.status, `${label}: production build failed:\n${prod.output}`).toBe(0);
    const e2e = buildMacro(`dist-${label}-e2e`, { PE_TESTIDS: 'on' });
    expect(e2e.status, `${label}: E2E build failed:\n${e2e.output}`).toBe(0);

    const production = await readLane(`dist-${label}-prod`);
    expect(production.errors, `${label}: production page errors`).toEqual([]);
    expect(production.stamped, `${label}: production carries no attribute`).toBe(0);
    expect(production.text, `${label}: production renders the route result`).toBe('safe-update');
    const e2eLane = await readLane(`dist-${label}-e2e`);
    expect(e2eLane.errors, `${label}: E2E page errors`).toEqual([]);
    expect(e2eLane.values, `${label}: the E2E lane keeps the stamp`).toEqual(['pe1.watchlist.root']);
    expect(e2eLane.text, `${label}: both lanes render the same text`).toBe(production.text);
  });
}

test('round 15 macro: the three proven forms still ship in both lanes', async () => {
  test.setTimeout(600_000);
  const forms: [string, string, string][] = [
    [
      'inline-literal',
      [],
      `<main {...{ title: props.title }} {...testIdProps('watchlist.root')}><h1>{props.title}</h1></main>`,
    ],
    [
      'local-const',
      [`const viewProps = { title: 'const-view' };`],
      `<main {...viewProps} {...testIdProps('watchlist.root')}><h1>{viewProps.title}</h1></main>`,
    ],
    [
      'helper',
      [HELPER_IMPORT],
      `<main {...omitTestIdAttribute(props)} {...testIdProps('watchlist.root')}><h1>{props.title}</h1></main>`,
    ],
  ];
  for (const [label, extra, element] of forms) {
    write(macroApp([KEY_LINE, PROPS_LINE, ...extra], element));
    expect(tsc().status, `${label}: valid TypeScript`).toBe(0);
    expect(cli('generate', '--macro', '--out', 'generated/registry.ts').status, `${label}: generate`).toBe(0);
    expect(cli('check', '--macro', '--out', 'generated/registry.ts').status, `${label}: check`).toBe(0);
    const prod = buildMacro(`dist-form-${label}-prod`);
    expect(prod.status, `${label}: production build failed:\n${prod.output}`).toBe(0);
    const e2e = buildMacro(`dist-form-${label}-e2e`, { PE_TESTIDS: 'on' });
    expect(e2e.status, `${label}: E2E build failed:\n${e2e.output}`).toBe(0);
    const production = await readLane(`dist-form-${label}-prod`);
    expect(production.errors, `${label}: production page errors`).toEqual([]);
    expect(production.stamped, `${label}: production carries no attribute`).toBe(0);
    const e2eLane = await readLane(`dist-form-${label}-e2e`);
    expect(e2eLane.errors, `${label}: E2E page errors`).toEqual([]);
    expect(e2eLane.values, `${label}: E2E keeps the stamp`).toEqual(['pe1.watchlist.root']);
    expect(e2eLane.text, `${label}: both lanes render the same text`).toBe(production.text);
  }
});

/** The strict pairs: a captured key whose safe order depends on an unprovable call. */
const STRICT_HEAD = [
  `import { defineTestId, testIdProps } from '@playwright-elements/testids';`,
  ``,
  `const retryId = defineTestId('app.retry', { type: 'factory' });`,
  ``,
].join('\n');

const STRICT_PAIRS: [string, string[]][] = [
  [
    'conditional-member-write',
    [
      `  function render() {`,
      `    return <h1 {...testIdProps(retryId(key))}>Ready</h1>;`,
      `  }`,
      `  const holder = { run: render };`,
      `  if (document.documentElement.dataset.skip === 'on') holder.run = () => <h1>Safe</h1>;`,
      `  const view = holder.run();`,
      `  const key = 'w1';`,
      `  return view;`,
    ],
  ],
  [
    'uncalled-function-write',
    [
      `  function render() {`,
      `    return <h1 {...testIdProps(retryId(key))}>Ready</h1>;`,
      `  }`,
      `  const holder = { run: render };`,
      `  function later() { holder.run = () => <h1>Safe</h1>; }`,
      `  void later;`,
      `  const view = holder.run();`,
      `  const key = 'w1';`,
      `  return view;`,
    ],
  ],
  [
    'bind-before-write',
    [
      `  function render() {`,
      `    return <h1 {...testIdProps(retryId(key))}>Ready</h1>;`,
      `  }`,
      `  const holder = { run: render };`,
      `  const bound = holder.run.bind(holder);`,
      `  holder.run = () => <h1>Safe</h1>;`,
      `  const view = bound();`,
      `  const key = 'w1';`,
      `  return view;`,
    ],
  ],
];

for (const [label, body] of STRICT_PAIRS) {
  test(`round 15 strict ${label}: production refuses the capture and the parameter form ships`, async () => {
    test.setTimeout(600_000);
    write([STRICT_HEAD, `export default function App() {`, ...body, `}`, ``].join('\n'));
    expect(tsc().status, `${label}: valid TypeScript`).toBe(0);
    const refusedBuild = buildStrict(`dist-strict-${label}-prod`);
    expect(refusedBuild.status, `${label}: production must refuse:\n${refusedBuild.output}`).not.toBe(0);
    expect(refusedBuild.output, `${label}: the diagnostic is SIDE_EFFECT`).toContain('SIDE_EFFECT');
    expect(refusedBuild.output, `${label}: the message names the migration`).toMatch(/pass the prepared key as a parameter/);
    expect(existsSync(join(consumer, `dist-strict-${label}-prod`)), `${label}: no artifact may be written`).toBe(false);

    // The migration: the key arrives as a parameter, initialized before the call.
    write(
      [
        STRICT_HEAD,
        `export default function App() {`,
        `  function render(key: string) {`,
        `    if (!key.trim()) throw new Error('Invalid retry key');`,
        `    return <h1 {...testIdProps(retryId(key))}>Ready</h1>;`,
        `  }`,
        `  const holder = { run: () => 'Safe' };`,
        `  const note = holder.run();`,
        `  const key = 'w1';`,
        `  return <main title={note}>{render(key)}</main>;`,
        `}`,
        ``,
      ].join('\n'),
    );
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
