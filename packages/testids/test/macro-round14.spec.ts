/**
 * Round-14 reproductions, repeated from a FRESH tarball.
 *
 * Five shapes reached the spread object while the analysis saw nothing, or
 * refused a build that should pass:
 *
 * - an OPTIONAL tuple spread delivers the width it HAS, not the width its type
 *   allows (`const prefix: [number?] = []; decorate(...prefix, props)` puts
 *   `props` in the FIRST parameter, and counting the type's 1 slot checked
 *   `_unused` instead);
 * - `const target = input || {}` stores the parameter, so the logical value is
 *   written through - a truthiness TEST is safe, a stored logical value is not;
 * - a member holds the value its last assignment put there (`holder.render =
 *   render`), not the arrow the literal spelled;
 * - a container bound by ASSIGNMENT (`alias = holder`), through a member
 *   (`const alias = state.holder`) or reached through `this` in a getter is the
 *   same container / the same object;
 * - a destructuring DEFAULT that cannot run (`const source = { attrs: dictionary }`)
 *   is not a route to `props`.
 *
 * Every case runs the consumer pipeline: `tsc --noEmit`, `generate --macro`,
 * `check --macro`, a stripping build and the `PE_TESTIDS=on` build, and the
 * positives are opened in Chromium in both lanes.
 */

import { test, expect, chromium, type Browser } from '@playwright/test';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, cpSync, writeFileSync } from 'node:fs';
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
  `export default defineConfig({`,
  `  plugins: [testIdsPlugin({ macro: true }), react()],`,
  `  build: { sourcemap: true },`,
  `});`,
  ``,
].join('\n');

/** The legacy lane the strict case belongs to. */
const STRICT_CONFIG = [
  `import { defineConfig } from 'vite';`,
  `import react from '@vitejs/plugin-react';`,
  `import { testIdsPlugin } from '@playwright-elements/testids/vite';`,
  ``,
  `export default defineConfig({`,
  `  plugins: [testIdsPlugin({ strip: 'strict' }), react()],`,
  `  build: { sourcemap: true },`,
  `});`,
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
  '<!doctype html>\n<html>\n  <head><meta charset="utf-8" /><title>round14</title></head>\n  <body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body>\n</html>\n';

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
/**
 * The migration for a route this release does not prove: the object still
 * reaches the call or the container, and the element spreads the verified
 * helper instead of the raw object.
 */
const HELPER_IMPORT = `import { omitTestIdAttribute } from '@playwright-elements/testids/strippable';`;
const HELPER_SPREAD = `{...omitTestIdAttribute(props)}`;

const macroApp = (
  setup: readonly string[],
  element = `<main {...props} {...testIdProps('watchlist.root')}>Hello</main>`,
): string => [...setup, ``, `export default function App() {`, `  return ${element};`, `}`, ``].join('\n');

/** Serves a built lane from disk. */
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
  title: string | null;
  text: string;
  errors: string[];
}

let work = '';
let consumer = '';
let installed = '';
let browser: Browser;

const appFile = (): string => join(consumer, 'src/App.tsx');
const registryFile = (): string => join(consumer, 'generated/registry.ts');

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

const dist = (out: string): string => {
  const parts: string[] = [];
  const walk = (dir: string): void => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else parts.push(readFileSync(full, 'utf8'));
    }
  };
  walk(join(consumer, out));
  return parts.join('\n');
};

const write = (source: string): void => {
  writeFileSync(appFile(), source);
};

const resetArtifacts = (): void => {
  rmSync(join(consumer, 'generated'), { recursive: true, force: true });
  rmSync(join(consumer, 'src/testIds'), { recursive: true, force: true });
  for (const out of readdirSync(consumer).filter((name) => name.startsWith('dist-'))) {
    rmSync(join(consumer, out), { recursive: true, force: true });
  }
};

/** The refusal contract of one non-zero run. */
const refused = (label: string, output: string, out: string, codes: readonly string[]): void => {
  expect(codes.some((code) => output.includes(code)), `${label} must report ${codes.join('/')}:\n${output}`).toBe(true);
  expect(output, `${label} needs file:line:col:\n${output}`).toMatch(/src\/App\.tsx:\d+:\d+/);
  const text = dist(out);
  for (const token of ['data-testid', 'pe1.']) {
    expect(text.includes(token), `${label} left ${token} in ${out}`).toBe(false);
  }
};

/**
 * The strict refusal of a closure that reads the key before it exists: the
 * build must fail, name the broken proof, and write nothing that renders.
 */
const strictRefusal = (source: string, out: string, label: string): void => {
  write(source);
  const typed = tsc();
  expect(typed.status, `${label} must be valid TypeScript:\n${typed.stdout}${typed.stderr}`).toBe(0);
  const refusedBuild = buildStrict(out);
  expect(refusedBuild.status, `${label} (prod) must refuse:\n${refusedBuild.output}`).not.toBe(0);
  expect(refusedBuild.output, `${label} (prod) must report SIDE_EFFECT:\n${refusedBuild.output}`).toContain('SIDE_EFFECT');
  expect(refusedBuild.output, `${label} (prod) must name the broken proof:\n${refusedBuild.output}`).toContain(
    'temporal dead zone',
  );
  expect(existsSync(join(consumer, out)) && dist(out).includes('Ready'), `${label} (prod) shipped the page`).toBe(false);
  resetArtifacts();
};

const readLane = async (dir: string, click?: string): Promise<Lane> => {
  const { server, port } = await serveDir(join(consumer, dir));
  const page = await browser.newPage();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  try {
    await page.goto(`http://127.0.0.1:${port}/`);
    await page.waitForFunction(() => (document.getElementById('root')?.childElementCount ?? 0) > 0, undefined, {
      timeout: 15_000,
    });
    if (click) {
      await page.click(click);
      await page.waitForFunction(() => (document.querySelector('main h1')?.textContent ?? '') === '1', undefined, {
        timeout: 5_000,
      });
    }
    const dom = await page.evaluate(() => ({
      stamped: document.querySelectorAll('[data-testid]').length,
      values: [...document.querySelectorAll('[data-testid]')].map((element) => element.getAttribute('data-testid') ?? ''),
      title: document.querySelector('main')?.getAttribute('title') ?? null,
      text: document.querySelector('main')?.textContent ?? '',
    }));
    return { ...dom, errors };
  } catch (error) {
    return { stamped: -1, values: [], title: null, text: '', errors: [...errors, String(error)] };
  } finally {
    await page.close();
    server.close();
  }
};

/** The accepted app every refusal is compared against. */
const ACCEPTED = macroApp([KEY_LINE, PROPS_LINE]);

// red-run

test.beforeAll(async () => {
  test.setTimeout(600_000);
  work = mkdtempSync(join(tmpdir(), 'pe-round14-'));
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
  writeFileSync(join(consumer, 'package.json'), JSON.stringify({ name: 'round14-consumer', private: true, type: 'module' }));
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
  writeFileSync(join(consumer, 'src/vite-env.d.ts'), ENV_DTS);
  writeFileSync(join(consumer, 'src/main.tsx'), MAIN_SOURCE);
  write(ACCEPTED);

  const typed = tsc();
  expect(typed.status, `tsc (accepted) failed:\n${typed.stdout}${typed.stderr}`).toBe(0);
  const generated = cli('generate', '--macro', '--out', 'generated/registry.ts');
  expect(generated.status, `generate --macro (accepted) failed:\n${generated.stdout}${generated.stderr}`).toBe(0);
  browser = await chromium.launch();
});

test.afterAll(async () => {
  await browser?.close();
  rmSync(work, { recursive: true, force: true });
});

/** The shape under test: refused by the CLI and both build lanes. */
const REFUSED: [string, string][] = [
  [
    '1 optional tuple width',
    macroApp([
      KEY_LINE,
      PROPS_LINE,
      `const prefix: [number?] = [];`,
      `function decorate(target: Record<string, string> | number | undefined, _unused?: unknown) {`,
      `  if (target && typeof target === 'object') target[key] = 'optional-tuple-width';`,
      `}`,
      `decorate(...prefix, props);`,
    ]),
  ],
  [
    '2 logical callee alias',
    macroApp([
      KEY_LINE,
      PROPS_LINE,
      `function decorate(input?: Record<string, string>) {`,
      `  const target = input || {};`,
      `  target[key] = 'logical-callee-alias';`,
      `}`,
      `decorate(props);`,
    ]),
  ],
  [
    '4a assigned alias',
    macroApp([
      KEY_LINE,
      PROPS_LINE,
      `const holder = { attrs: {} as Record<string, string> };`,
      `let alias: typeof holder;`,
      `alias = holder;`,
      `alias.attrs = props;`,
      `holder.attrs[key] = 'assigned-container';`,
    ]),
  ],
  [
    '4b getter receiver',
    macroApp([
      KEY_LINE,
      PROPS_LINE,
      `const holder = { attrs: props, get active() { return this.attrs; } };`,
      `holder.active[key] = 'getter-receiver';`,
    ]),
  ],
  [
    '4c alias of a member',
    macroApp([
      KEY_LINE,
      PROPS_LINE,
      `const holder = { attrs: {} as Record<string, string> };`,
      `const state = { holder };`,
      `const alias = state.holder;`,
      `alias.attrs = props;`,
      `state.holder.attrs[key] = 'alias-member-receiver';`,
    ]),
  ],
];

for (const [label, source] of REFUSED) {
  test(`round 14 P1-${label} is refused by the CLI and both build lanes`, () => {
    test.setTimeout(600_000);
    const registryBytes = readFileSync(registryFile(), 'utf8');
    write(source);
    const typed = tsc();
    expect(typed.status, `${label} must still be valid TypeScript:\n${typed.stdout}${typed.stderr}`).toBe(0);
    for (const command of ['generate', 'check'] as const) {
      const run = cli(command, '--macro', '--out', 'generated/registry.ts');
      expect(run.status, `${label}: ${command} --macro must exit 2:\n${run.stdout}${run.stderr}`).toBe(2);
      expect(run.stdout + run.stderr, `${label}: ${command} must report UNSAFE_SPREAD`).toContain('UNSAFE_SPREAD');
      expect(run.stdout + run.stderr, `${label}: ${command} needs coordinates`).toMatch(/App\.tsx:\d+:\d+/);
    }
    expect(readFileSync(registryFile(), 'utf8'), `${label}: a refused generate must not touch the registry`).toBe(
      registryBytes,
    );
    for (const lane of ['prod', 'e2e'] as const) {
      const out = `dist-p1-${label.split(' ')[0]}-${lane}`;
      const result = buildMacro(out, lane === 'e2e' ? { PE_TESTIDS: 'on' } : {});
      expect(result.status, `${label} (${lane}) must fail:\n${result.output}`).not.toBe(0);
      refused(`${label} (${lane})`, result.output, out, ['UNSAFE_SPREAD']);
    }
    write(ACCEPTED);
    resetArtifacts();
    expect(cli('generate', '--macro', '--out', 'generated/registry.ts').status, 'the accepted app generates again').toBe(0);
  });
}

/** The positive control of each shape: green in both lanes, same DOM. */
const CONTROLS: [string, string, string, string, string][] = [
  [
    '1 optional tuple [42]',
    macroApp([
      HELPER_IMPORT,
      KEY_LINE,
      PROPS_LINE,
      `const prefix: [number?] = [42];`,
      `function decorate(target: Record<string, string> | number | undefined, _unused?: unknown) {`,
      `  if (target && typeof target === 'object') target.title = 'safe-update';`,
      `}`,
      `decorate(...prefix, props);`,
    ], `<main ${HELPER_SPREAD} {...testIdProps('watchlist.root')}>{props.title}</main>`),
    'the optional tuple carries its one value, so props lands on the unused parameter',
    'safe',
    'safe',
  ],
  [
    '2 logical test',
    macroApp([
      HELPER_IMPORT,
      KEY_LINE,
      PROPS_LINE,
      `function decorate(input?: Record<string, string>) {`,
      `  if (input) input.title = 'safe-update';`,
      `}`,
      `decorate(props);`,
    ], `<main ${HELPER_SPREAD} {...testIdProps('watchlist.root')}>{props.title}</main>`),
    'the logical value is only TESTED, so nothing is handed on',
    'safe-update',
    'safe-update',
  ],
  [
    '4a independent alias',
    macroApp([
      HELPER_IMPORT,
      KEY_LINE,
      PROPS_LINE,
      `const holder = { attrs: {} as Record<string, string> };`,
      `const independent = { attrs: {} as Record<string, string> };`,
      `let alias: typeof holder;`,
      `alias = independent;`,
      `alias.attrs = props;`,
      `holder.attrs.title = 'safe-update';`,
    ], `<main ${HELPER_SPREAD} {...testIdProps('watchlist.root')}>{holder.attrs.title}</main>`),
    'the alias names an independent container',
    'safe',
    'safe-update',
  ],
  [
    '4b getter other member',
    macroApp([
      HELPER_IMPORT,
      KEY_LINE,
      PROPS_LINE,
      `const independent: Record<string, string> = { title: 'x' };`,
      `const holder = { attrs: props, other: independent, get active() { return this.other; } };`,
      `holder.active.title = 'safe-update';`,
    ], `<main ${HELPER_SPREAD} {...testIdProps('watchlist.root')}>{independent.title}</main>`),
    "the getter reads another member of its receiver",
    'safe',
    'safe-update',
  ],
  [
    '4c independent member alias',
    macroApp([
      HELPER_IMPORT,
      KEY_LINE,
      PROPS_LINE,
      `const independent = { attrs: {} as Record<string, string> };`,
      `const holder = { attrs: {} as Record<string, string> };`,
      `const state = { holder: independent };`,
      `const alias = state.holder;`,
      `alias.attrs = props;`,
      `holder.attrs.title = 'safe-update';`,
    ], `<main ${HELPER_SPREAD} {...testIdProps('watchlist.root')}>{holder.attrs.title}</main>`),
    'the member holds an independent container',
    'safe',
    'safe-update',
  ],
];

for (const [label, source, why, expectedTitle, expectedText] of CONTROLS) {
  test(`round 14 control-${label}: ${why}, the element spreads the helper, and both lanes render it`, async () => {
    test.setTimeout(600_000);
    write(source);
    const typed = tsc();
    expect(typed.status, `control-${label} must be valid TypeScript:\n${typed.stdout}${typed.stderr}`).toBe(0);
    const generated = cli('generate', '--macro', '--out', 'generated/registry.ts');
    expect(generated.status, `control-${label}: generate failed:\n${generated.stdout}${generated.stderr}`).toBe(0);
    expect(cli('check', '--macro', '--out', 'generated/registry.ts').status, `control-${label}: check drifted`).toBe(0);
    const prod = buildMacro(`dist-ctrl-${label.split(' ')[0]}-prod`);
    expect(prod.status, `control-${label}: production build failed:\n${prod.output}`).toBe(0);
    const e2e = buildMacro(`dist-ctrl-${label.split(' ')[0]}-e2e`, { PE_TESTIDS: 'on' });
    expect(e2e.status, `control-${label}: E2E build failed:\n${e2e.output}`).toBe(0);

    const production = await readLane(`dist-ctrl-${label.split(' ')[0]}-prod`);
    expect(production.errors, `control-${label}: production page errors`).toEqual([]);
    expect(production.stamped, `control-${label}: production carries no attribute`).toBe(0);
    expect(production.title, `control-${label}: production keeps the ordinary props`).toBe(expectedTitle);
    expect(production.text, `control-${label}: production renders the marker`).toContain(expectedText);
    const e2eLane = await readLane(`dist-ctrl-${label.split(' ')[0]}-e2e`);
    expect(e2eLane.errors, `control-${label}: E2E page errors`).toEqual([]);
    expect(e2eLane.values, `control-${label}: the E2E lane keeps the stamp`).toEqual(['pe1.watchlist.root']);
    expect(e2eLane.title, `control-${label}: both lanes keep the props`).toBe(production.title);
    expect(e2eLane.text, `control-${label}: both lanes render the same text`).toBe(production.text);
    resetArtifacts();
  });
}

/**
 * Round-14 P2: a default that cannot run. The source always carries `attrs`, so
 * the destructuring default never binds `props` - the build must pass and the
 * dictionary write must be what renders.
 */
test('round 14 P2-5: a destructuring default that cannot run keeps the helper form provable', async () => {
  test.setTimeout(600_000);
  write(
    // `props` appears in a pattern default, so the element spreads the explicit
    // helper; the default itself and the dictionary write stay as they were.
    macroApp([
      HELPER_IMPORT,
      `const key = document.documentElement.dataset.token ?? 'greeting';`,
      `const props = { title: 'safe' };`,
      `const dictionary: Record<string, string> = { greeting: 'Before' };`,
      `const source = { attrs: dictionary };`,
      `const { attrs = props } = source;`,
      `;(attrs as Record<string, string>)[key] = 'After';`,
    ], `<main ${HELPER_SPREAD} {...testIdProps('watchlist.root')}>{dictionary.greeting}</main>`),
  );
  const typed = tsc();
  expect(typed.status, `P2-5 must be valid TypeScript:\n${typed.stdout}${typed.stderr}`).toBe(0);
  for (const command of ['generate', 'check'] as const) {
    const run = cli(command, '--macro', '--out', 'generated/registry.ts');
    expect(run.status, `P2-5: ${command} must accept the spread:\n${run.stdout}${run.stderr}`).toBe(0);
  }
  const prod = buildMacro('dist-p2-default-prod');
  expect(prod.status, `P2-5: production build failed:\n${prod.output}`).toBe(0);
  const e2e = buildMacro('dist-p2-default-e2e', { PE_TESTIDS: 'on' });
  expect(e2e.status, `P2-5: E2E build failed:\n${e2e.output}`).toBe(0);
  const production = await readLane('dist-p2-default-prod');
  expect(production.errors, 'P2-5: production page errors').toEqual([]);
  expect(production.stamped, 'P2-5: production carries no attribute').toBe(0);
  expect(production.title, 'P2-5: production keeps the ordinary props').toBe('safe');
  expect(production.text, 'P2-5: production renders the dictionary update').toContain('After');
  const e2eLane = await readLane('dist-p2-default-e2e');
  expect(e2eLane.errors, 'P2-5: E2E page errors').toEqual([]);
  expect(e2eLane.values).toEqual(['pe1.watchlist.root']);
  expect(e2eLane.text).toBe(production.text);
  resetArtifacts();
});

test('round 14 P2-5 negative: a default that CAN run is still refused', () => {
  test.setTimeout(600_000);
  write(
    macroApp([
      `const key = document.documentElement.dataset.token ?? 'greeting';`,
      `const props = { title: 'safe' };`,
      `const dictionary: Record<string, string> = { greeting: 'Before' };`,
      `const source: { attrs?: Record<string, string> } = {};`,
      `const { attrs = props } = source;`,
      `;(attrs as Record<string, string>)[key] = 'destructuring-default';`,
    ]),
  );
  const typed = tsc();
  expect(typed.status, `P2-5 negative must be valid TypeScript:\n${typed.stdout}${typed.stderr}`).toBe(0);
  for (const command of ['generate', 'check'] as const) {
    const run = cli(command, '--macro', '--out', 'generated/registry.ts');
    expect(run.status, `P2-5 negative: ${command} must exit 2:\n${run.stdout}${run.stderr}`).toBe(2);
    expect(run.stdout + run.stderr).toContain('UNSAFE_SPREAD');
  }
  for (const lane of ['prod', 'e2e'] as const) {
    const out = `dist-p2-neg-${lane}`;
    const result = buildMacro(out, lane === 'e2e' ? { PE_TESTIDS: 'on' } : {});
    expect(result.status, `P2-5 negative (${lane}) must fail:\n${result.output}`).not.toBe(0);
    refused(`P2-5 negative (${lane})`, result.output, out, ['UNSAFE_SPREAD']);
  }
  resetArtifacts();
});

/**
 * Round-14 strict: the member a call reads is the value the last assignment put
 * there. The literal spells a safe arrow and `holder.render = render` decides
 * what runs before `key` exists.
 */
const STRICT_HEAD = [
  `import { defineTestId, testIdProps } from '@playwright-elements/testids';`,
  ``,
  `const retryId = defineTestId('app.retry', { type: 'factory' });`,
  ``,
  `export default function App() {`,
  `  function render() {`,
  `    return <h1 {...testIdProps(retryId(key))}>Ready</h1>;`,
  `  }`,
];

test('round 14 strict: a reassigned member called before the key is refused', () => {
  test.setTimeout(600_000);
  strictRefusal(
    [...STRICT_HEAD, `  const holder = { render: () => <h1>Safe</h1> };`, `  holder.render = render;`, `  const view = holder.render();`, `  const key = 'w1';`, `  return view;`, `}`, ``].join('\n'),
    'dist-strict-prod',
    'strict reassigned member',
  );
});

test('round 14 strict: the same member reached through another container is refused', () => {
  test.setTimeout(600_000);
  strictRefusal(
    [...STRICT_HEAD, `  const holder = { run: render };`, `  const state = { holder };`, `  const view = state.holder.run();`, `  const key = 'w1';`, `  return view;`, `}`, ``].join('\n'),
    'dist-strict-nested-prod',
    'strict nested member',
  );
});

test('round 14 strict: a bound copy of the member is refused', () => {
  test.setTimeout(600_000);
  strictRefusal(
    [...STRICT_HEAD, `  const holder = { run: render };`, `  const run = holder.run.bind(holder);`, `  const view = run();`, `  const key = 'w1';`, `  return view;`, `}`, ``].join('\n'),
    'dist-strict-bound-prod',
    'strict bound member',
  );
});

test('round 14 strict control: the reassigned member is called after the key is initialized', async () => {
  test.setTimeout(600_000);
  write(
    [
      `import { defineTestId, testIdProps } from '@playwright-elements/testids';`,
      ``,
      `const retryId = defineTestId('app.retry', { type: 'factory' });`,
      ``,
      `export default function App() {`,
      `  function render() {`,
      `    return <h1 {...testIdProps(retryId(key))}>Ready</h1>;`,
      `  }`,
      `  const holder = { render: () => 'safe' };`,
      `  holder.render = () => 'safe';`,
      `  const key = 'w1';`,
      // A written member has no provable value, so the call moves after the
      // key: the same string, no early call to prove.
      `  const note = holder.render();`,
      `  return <main title={note}>{render()}</main>;`,
      `}`,
      ``,
    ].join('\n'),
  );
  const typed = tsc();
  expect(typed.status, `strict control must be valid TypeScript:\n${typed.stdout}${typed.stderr}`).toBe(0);
  const prod = buildStrict('dist-strict-control-prod');
  expect(prod.status, `strict control (prod) must build:\n${prod.output}`).toBe(0);
  const e2e = buildStrict('dist-strict-control-e2e', { PE_TESTIDS: 'on' });
  expect(e2e.status, `strict control (e2e) must build:\n${e2e.output}`).toBe(0);
  const production = await readLane('dist-strict-control-prod');
  expect(production.errors, 'strict control: production page errors').toEqual([]);
  expect(production.stamped, 'strict control: production carries no attribute').toBe(0);
  expect(production.text, 'strict control: production renders the closure').toContain('Ready');
  const e2eLane = await readLane('dist-strict-control-e2e');
  expect(e2eLane.errors, 'strict control: E2E page errors').toEqual([]);
  expect(e2eLane.values, 'strict control: the E2E lane keeps the stamp').toEqual(['app-retry-w1']);
  expect(e2eLane.text).toBe(production.text);
  resetArtifacts();
});
