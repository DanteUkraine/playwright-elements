/**
 * Round-13 reproductions, repeated from a FRESH tarball.
 *
 * Six shapes let the analyzer lose the object a JSX spread reads: a write
 * through an ALIAS of the container (`alias.attrs = props`), an object pattern's
 * DEFAULT (`{ attrs = props }`), the target of an ASSIGNMENT pattern
 * (`({ props: target } = { props })`), a GETTER handing the object back
 * (`{ get attrs() { return props } }`), a TUPLE member written after the literal
 * (`args[1] = props; decorate(...args)`), and an ARRAY REST window that was
 * re-indexed onto the prefix it leaves behind. A production build finished green
 * in all six while the artifact carried a runtime-built `data-testid`.
 *
 * Two shapes were the mirror image - a rest object that already lost the spread
 * object refused a write into its own dictionary - and the strict lane matched a
 * closure by the NAME it was called with instead of the function it holds: an
 * object member called differently went unguarded, while an independent
 * same-named method refused a valid build.
 *
 * Every case runs the whole consumer pipeline: `tsc --noEmit`, `generate
 * --macro`, `check --macro`, a stripping build and the `PE_TESTIDS=on` build.
 * A refused build leaves no artifact, so the browser oracle runs on the
 * positives: the production DOM carries no test attribute, the E2E lane carries
 * exactly the stamps, and both lanes render the same text without a page error.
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

/** The legacy lane the strict cases belong to. */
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
  '<!doctype html>\n<html>\n  <head><meta charset="utf-8" /><title>round13</title></head>\n  <body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body>\n</html>\n';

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

/**
 * A macro app whose `setup` runs at module scope, followed by the element that
 * spreads `props` and the stamp. Every refused shape replaces this whole file.
 */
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

/** The generated registry `generate` wrote; restored by `resetRegistry`. */
const resetArtifacts = (): void => {
  rmSync(join(consumer, 'generated'), { recursive: true, force: true });
  rmSync(join(consumer, 'src/testIds'), { recursive: true, force: true });
  for (const out of readdirSync(consumer).filter((name) => name.startsWith('dist-'))) {
    rmSync(join(consumer, out), { recursive: true, force: true });
  }
};

/**
 * The refusal contract of one non-zero run: the diagnostic code, the
 * coordinates, and no artifact left carrying the attribute or a stamp.
 */
const refused = (label: string, output: string, out: string, codes: readonly string[]): void => {
  expect(codes.some((code) => output.includes(code)), `${label} must report ${codes.join('/')}:\n${output}`).toBe(true);
  expect(output, `${label} needs file:line:col:\n${output}`).toMatch(/src\/App\.tsx:\d+:\d+/);
  const text = dist(out);
  for (const token of ['data-testid', 'pe1.']) {
    expect(text.includes(token), `${label} left ${token} in ${out}`).toBe(false);
  }
};

/** Renders one built lane in Chromium and reads the DOM back. */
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

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  test.setTimeout(600_000);
  work = mkdtempSync(join(tmpdir(), 'pe-round13-'));
  // 1. pack the tree as it stands: no repo symlink may hide a missing file.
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

  // 2. a clean consumer holding the released artifact.
  consumer = join(work, 'consumer');
  mkdirSync(consumer, { recursive: true });
  writeFileSync(join(consumer, 'package.json'), JSON.stringify({ name: 'round13-consumer', private: true, type: 'module' }));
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

  // The toolchain ships the package as a SYMLINK; the released copy is real.
  const kept = join(work, 'kept');
  mkdirSync(kept, { recursive: true });
  cpSync(installed, join(kept, 'named'), { recursive: true, dereference: true });
  rmSync(join(consumer, 'node_modules/@playwright-elements'), { recursive: true, force: true });
  cpSync(join(prepareToolchain(), 'node_modules'), join(consumer, 'node_modules'), { recursive: true });
  rmSync(installed, { recursive: true, force: true });
  cpSync(join(kept, 'named'), installed, { recursive: true, dereference: true });

  // 3. the app every lane is observed on.
  mkdirSync(join(consumer, 'src'), { recursive: true });
  writeFileSync(join(consumer, 'tsconfig.json'), TSCONFIG);
  writeFileSync(join(consumer, 'index.html'), INDEX_HTML);
  writeFileSync(join(consumer, 'vite.config.ts'), VITE_CONFIG);
  writeFileSync(join(consumer, 'vite.strict.config.ts'), STRICT_CONFIG);
  writeFileSync(join(consumer, 'src/vite-env.d.ts'), ENV_DTS);
  writeFileSync(join(consumer, 'src/main.tsx'), MAIN_SOURCE);
  write(ACCEPTED);

  // 4. the accepted app must pass every entry point before a mutant is tried.
  const typed = tsc();
  expect(typed.status, `tsc (accepted) failed:\n${typed.stdout}${typed.stderr}`).toBe(0);
  const generated = cli('generate', '--macro', '--out', 'generated/registry.ts');
  expect(generated.status, `generate --macro (accepted) failed:\n${generated.stdout}${generated.stderr}`).toBe(0);
  expect(readFileSync(registryFile(), 'utf8')).toContain('root: stampId("watchlist.root")');
  browser = await chromium.launch();
});

test.afterAll(async () => {
  await browser?.close();
  rmSync(work, { recursive: true, force: true });
});

/**
 * Round-13 P1: one route per test. A refused `generate` must leave the
 * previously generated registry byte-identical, and neither lane may emit an
 * artifact carrying the attribute.
 */
const P1: [string, string][] = [
  [
    'A: an alias of the container',
    macroApp([
      KEY_LINE,
      PROPS_LINE,
      `const holder = { attrs: {} as Record<string, string> };`,
      `const alias = holder;`,
      `alias.attrs = props;`,
      `holder.attrs[key] = 'alias-container-write';`,
    ]),
  ],
  [
    'B: an object pattern default',
    macroApp([
      KEY_LINE,
      PROPS_LINE,
      `const source: { attrs?: Record<string, string> } = {};`,
      `const { attrs = props } = source;`,
      `attrs[key] = 'destructuring-default';`,
    ]),
  ],
  [
    'C: an assignment pattern',
    macroApp([
      KEY_LINE,
      PROPS_LINE,
      `let target: Record<string, string> = {};`,
      `;({ props: target } = { props });`,
      `target[key] = 'destructuring-write';`,
    ]),
  ],
  [
    'D: a getter handing the object back',
    macroApp([
      KEY_LINE,
      PROPS_LINE,
      `const holder = { get attrs() { return props } };`,
      `holder.attrs[key] = 'getter-container';`,
    ]),
  ],
  [
    'E: a tuple extended after the literal',
    macroApp([
      KEY_LINE,
      PROPS_LINE,
      `function decorate(name: string, obj?: Record<string, string>) {`,
      `  if (obj) obj[name] = 'tuple-extended';`,
      `}`,
      `const args: [string, Record<string, string>?] = [key];`,
      `args[1] = props;`,
      `decorate(...args);`,
    ]),
  ],
  [
    'F: an array rest window',
    macroApp([
      KEY_LINE,
      PROPS_LINE,
      `const tuple = [{ greeting: 'Before' }, props] as const;`,
      `const [first, ...tail] = tuple;`,
      `void first;`,
      `tail[0][key] = 'rest-offset';`,
    ]),
  ],
];

for (const [label, source] of P1) {
  test(`round 13 P1-${label} is refused by the CLI and both build lanes`, () => {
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
      const out = `dist-p1-${label.slice(0, 1).toLowerCase()}-${lane}`;
      const result = buildMacro(out, lane === 'e2e' ? { PE_TESTIDS: 'on' } : {});
      expect(result.status, `${label} (${lane}) must fail:\n${result.output}`).not.toBe(0);
      refused(`${label} (${lane})`, result.output, out, ['UNSAFE_SPREAD']);
    }
    rmSync(appFile());
    write(ACCEPTED);
    resetArtifacts();
    expect(cli('generate', '--macro', '--out', 'generated/registry.ts').status, 'the accepted app generates again').toBe(0);
  });
}

/**
 * The positive control of each changed group: the same route, a callee or an
 * initializer that writes a key which cannot be the attribute. Both lanes must
 * build, the production DOM must carry no attribute, and both lanes must render
 * the value the route really produced - so each entry names the title and the
 * text the browser has to show.
 */
const CONTROLS: [string, string, string, string, string][] = [
  [
    'alias',
    macroApp([
      HELPER_IMPORT,
      KEY_LINE,
      PROPS_LINE,
      `const holder = { attrs: {} as Record<string, string> };`,
      `const alias = holder;`,
      `alias.attrs = props;`,
      `holder.attrs.title = 'safe-update';`,
    ], `<main ${HELPER_SPREAD} {...testIdProps('watchlist.root')}>{props.title}</main>`),
    'the alias stores the object, the write spells its own key, and the element spreads the helper',
    'safe-update',
    'safe-update',
  ],
  [
    'default',
    macroApp([
      KEY_LINE,
      PROPS_LINE,
      `const independent: Record<string, string> = { title: 'safe' };`,
      `const source: { attrs?: Record<string, string> } = {};`,
      `const { attrs = independent } = source;`,
      `attrs.title = 'safe-update';`,
    ], `<main {...props} {...testIdProps('watchlist.root')}>{independent.title}</main>`),
    'the default binds an independent object',
    'safe',
    'safe-update',
  ],
  [
    'getter',
    macroApp([
      KEY_LINE,
      PROPS_LINE,
      `const independent: Record<string, string> = { title: 'safe' };`,
      `const holder = { get attrs() { return independent } };`,
      `holder.attrs.title = 'safe-update';`,
    ], `<main {...props} {...testIdProps('watchlist.root')}>{independent.title}</main>`),
    'the getter returns an independent object',
    'safe',
    'safe-update',
  ],
  [
    'tuple',
    macroApp([
      HELPER_IMPORT,
      KEY_LINE,
      PROPS_LINE,
      `function decorate(name: string, obj?: Record<string, string>) {`,
      `  if (obj) obj.title = 'safe-update';`,
      `  void name;`,
      `}`,
      `const args: [string, Record<string, string>?] = [key];`,
      `args[1] = props;`,
      `decorate(...args);`,
    ], `<main ${HELPER_SPREAD} {...testIdProps('watchlist.root')}>{props.title}</main>`),
    'the tuple is extended, the callee writes only title, and the element spreads the helper',
    'safe-update',
    'safe-update',
  ],
];

for (const [label, source, why, expectedTitle, expectedText] of CONTROLS) {
  test(`round 13 control-${label}: ${why} and both lanes render it`, async () => {
    test.setTimeout(600_000);
    write(source);
    const typed = tsc();
    expect(typed.status, `control-${label} must be valid TypeScript:\n${typed.stdout}${typed.stderr}`).toBe(0);
    const generated = cli('generate', '--macro', '--out', 'generated/registry.ts');
    expect(generated.status, `control-${label}: generate failed:\n${generated.stdout}${generated.stderr}`).toBe(0);
    expect(cli('check', '--macro', '--out', 'generated/registry.ts').status, `control-${label}: check drifted`).toBe(0);
    const prod = buildMacro(`dist-ctrl-${label}-prod`);
    expect(prod.status, `control-${label}: production build failed:\n${prod.output}`).toBe(0);
    const e2e = buildMacro(`dist-ctrl-${label}-e2e`, { PE_TESTIDS: 'on' });
    expect(e2e.status, `control-${label}: E2E build failed:\n${e2e.output}`).toBe(0);

    const production = await readLane(`dist-ctrl-${label}-prod`);
    expect(production.errors, `control-${label}: production page errors`).toEqual([]);
    expect(production.stamped, `control-${label}: production carries no attribute`).toBe(0);
    expect(production.title, `control-${label}: production keeps the ordinary props`).toBe(expectedTitle);
    expect(production.text, `control-${label}: production renders what the route produced`).toContain(expectedText);
    const e2eLane = await readLane(`dist-ctrl-${label}-e2e`);
    expect(e2eLane.errors, `control-${label}: E2E page errors`).toEqual([]);
    expect(e2eLane.values, `control-${label}: the E2E lane keeps the stamp`).toEqual(['pe1.watchlist.root']);
    expect(e2eLane.title, `control-${label}: both lanes keep the props`).toBe(production.title);
    expect(e2eLane.text, `control-${label}: both lanes render the same text`).toBe(production.text);
    resetArtifacts();
  });
}

/**
 * Round-13 P2: a rest object that already lost the spread object. Both lanes
 * must accept it, the dictionary write must be what renders, and the negative
 * pair must still be refused.
 */
test('round 13 P2-object: a rest without props writes its own dictionary', async () => {
  test.setTimeout(600_000);
  // `holder` stores the object, so the element spreads the explicit helper: the
  // rest route and the dictionary write stay exactly as they were.
  write(
    macroApp([
      HELPER_IMPORT,
      `const key = document.documentElement.dataset.token ?? 'greeting';`,
      `const props = { title: 'safe' };`,
      `const dictionary: Record<string, string> = { greeting: 'Before' };`,
      `const holder = { props, dictionary };`,
      `const { props: extracted, ...rest } = holder;`,
      `void extracted;`,
      `function update(dst: typeof rest) { dst.dictionary[key] = 'After'; }`,
      `update(rest);`,
    ], `<main ${HELPER_SPREAD} {...testIdProps('watchlist.root')}>{rest.dictionary.greeting}</main>`),
  );
  const typed = tsc();
  expect(typed.status, `P2-object must be valid TypeScript:\n${typed.stdout}${typed.stderr}`).toBe(0);
  for (const command of ['generate', 'check'] as const) {
    const run = cli(command, '--macro', '--out', 'generated/registry.ts');
    expect(run.status, `P2-object: ${command} must accept the spread:\n${run.stdout}${run.stderr}`).toBe(0);
  }
  const prod = buildMacro('dist-p2-object-prod');
  expect(prod.status, `P2-object: production build failed:\n${prod.output}`).toBe(0);
  const e2e = buildMacro('dist-p2-object-e2e', { PE_TESTIDS: 'on' });
  expect(e2e.status, `P2-object: E2E build failed:\n${e2e.output}`).toBe(0);
  const production = await readLane('dist-p2-object-prod');
  expect(production.errors, 'P2-object: production page errors').toEqual([]);
  expect(production.stamped, 'P2-object: production carries no attribute').toBe(0);
  expect(production.title, 'P2-object: production keeps the ordinary props').toBe('safe');
  expect(production.text, 'P2-object: production renders the dictionary update').toContain('After');
  const e2eLane = await readLane('dist-p2-object-e2e');
  expect(e2eLane.errors, 'P2-object: E2E page errors').toEqual([]);
  expect(e2eLane.values).toEqual(['pe1.watchlist.root']);
  expect(e2eLane.text).toBe(production.text);
  resetArtifacts();
});

test('round 13 P2-array: an array rest writes the element after the prefix', async () => {
  test.setTimeout(600_000);
  // The tuple stores the object, so the element spreads the explicit helper.
  write(
    macroApp([
      HELPER_IMPORT,
      `const key = document.documentElement.dataset.token ?? 'greeting';`,
      `const props = { title: 'safe' };`,
      `const dictionary: Record<string, string> = { greeting: 'Before' };`,
      `const [first, ...tail] = [props, dictionary] as const;`,
      `void first;`,
      `tail[0][key] = 'After';`,
    ], `<main ${HELPER_SPREAD} {...testIdProps('watchlist.root')}>{tail[0].greeting}</main>`),
  );
  const typed = tsc();
  expect(typed.status, `P2-array must be valid TypeScript:\n${typed.stdout}${typed.stderr}`).toBe(0);
  for (const command of ['generate', 'check'] as const) {
    const run = cli(command, '--macro', '--out', 'generated/registry.ts');
    expect(run.status, `P2-array: ${command} must accept the spread:\n${run.stdout}${run.stderr}`).toBe(0);
  }
  const prod = buildMacro('dist-p2-array-prod');
  expect(prod.status, `P2-array: production build failed:\n${prod.output}`).toBe(0);
  const e2e = buildMacro('dist-p2-array-e2e', { PE_TESTIDS: 'on' });
  expect(e2e.status, `P2-array: E2E build failed:\n${e2e.output}`).toBe(0);
  const production = await readLane('dist-p2-array-prod');
  expect(production.errors, 'P2-array: production page errors').toEqual([]);
  expect(production.stamped, 'P2-array: production carries no attribute').toBe(0);
  expect(production.title, 'P2-array: production keeps the ordinary props').toBe('safe');
  expect(production.text, 'P2-array: production renders the rest write').toContain('After');
  const e2eLane = await readLane('dist-p2-array-e2e');
  expect(e2eLane.errors, 'P2-array: E2E page errors').toEqual([]);
  expect(e2eLane.values).toEqual(['pe1.watchlist.root']);
  expect(e2eLane.text).toBe(production.text);
  resetArtifacts();
});

test('round 13 P2-negative: an object rest still holding props is refused', () => {
  test.setTimeout(600_000);
  write(
    macroApp([
      KEY_LINE,
      PROPS_LINE,
      `const holder = { props, dictionary: { greeting: 'Before' } };`,
      `const { dictionary: picked, ...rest } = holder;`,
      `void picked;`,
      `rest.props[key] = 'rest-member';`,
    ]),
  );
  const typed = tsc();
  expect(typed.status, `P2-negative must be valid TypeScript:\n${typed.stdout}${typed.stderr}`).toBe(0);
  for (const command of ['generate', 'check'] as const) {
    const run = cli(command, '--macro', '--out', 'generated/registry.ts');
    expect(run.status, `P2-negative: ${command} must exit 2:\n${run.stdout}${run.stderr}`).toBe(2);
    expect(run.stdout + run.stderr).toContain('UNSAFE_SPREAD');
  }
  for (const lane of ['prod', 'e2e'] as const) {
    const out = `dist-p2-neg-${lane}`;
    const result = buildMacro(out, lane === 'e2e' ? { PE_TESTIDS: 'on' } : {});
    expect(result.status, `P2-negative (${lane}) must fail:\n${result.output}`).not.toBe(0);
    refused(`P2-negative (${lane})`, result.output, out, ['UNSAFE_SPREAD']);
  }
  resetArtifacts();
});

/**
 * The documented boundary: an app that really has to forward an unprovable
 * object goes through the verified helper, which strips the reserved key in
 * production and passes the props through in the E2E lane.
 */
test('round 13 escape: the alias and getter routes forward through omitTestIdAttribute', async () => {
  test.setTimeout(600_000);
  const escapes: [string, string][] = [
    [
      'alias',
      macroApp([
        `import { omitTestIdAttribute } from '@playwright-elements/testids/strippable';`,
        KEY_LINE,
        PROPS_LINE,
        `const holder = { attrs: {} as Record<string, string> };`,
        `const alias = holder;`,
        `alias.attrs = props;`,
        `holder.attrs[key] = 'alias-container-write';`,
      ], `<main {...omitTestIdAttribute(props)} {...testIdProps('watchlist.root')}>{props.title}</main>`),
    ],
    [
      'getter',
      macroApp([
        `import { omitTestIdAttribute } from '@playwright-elements/testids/strippable';`,
        KEY_LINE,
        PROPS_LINE,
        `const holder = { get attrs() { return props } };`,
        `holder.attrs[key] = 'getter-container';`,
      ], `<main {...omitTestIdAttribute(props)} {...testIdProps('watchlist.root')}>{props.title}</main>`),
    ],
  ];
  for (const [label, source] of escapes) {
    write(source);
    const typed = tsc();
    expect(typed.status, `escape-${label} must be valid TypeScript:\n${typed.stdout}${typed.stderr}`).toBe(0);
    const generated = cli('generate', '--macro', '--out', 'generated/registry.ts');
    expect(generated.status, `escape-${label}: generate failed:\n${generated.stdout}${generated.stderr}`).toBe(0);
    expect(cli('check', '--macro', '--out', 'generated/registry.ts').status, `escape-${label}: check drifted`).toBe(0);
    const prod = buildMacro(`dist-escape-${label}-prod`);
    expect(prod.status, `escape-${label}: production build failed:\n${prod.output}`).toBe(0);
    const e2e = buildMacro(`dist-escape-${label}-e2e`, { PE_TESTIDS: 'on' });
    expect(e2e.status, `escape-${label}: E2E build failed:\n${e2e.output}`).toBe(0);
    const production = await readLane(`dist-escape-${label}-prod`);
    expect(production.errors, `escape-${label}: production page errors`).toEqual([]);
    expect(production.stamped, `escape-${label}: production carries no attribute`).toBe(0);
    expect(production.title, `escape-${label}: production keeps the ordinary props`).toBe('safe');
    const e2eLane = await readLane(`dist-escape-${label}-e2e`);
    expect(e2eLane.errors, `escape-${label}: E2E page errors`).toEqual([]);
    expect(e2eLane.values, `escape-${label}: the E2E lane keeps the stamp`).toEqual(['pe1.watchlist.root']);
    expect(e2eLane.text).toBe(production.text);
    resetArtifacts();
  }
});

/**
 * The strict lane matches a call by the FUNCTION it denotes. An object member
 * called `run` that holds the closure is still the closure; an independent
 * method that happens to be called `render` is not.
 */
test('round 13 strict-P1: a closure called through another member name is refused', () => {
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
      `  const holder = { run: render };`,
      `  const view = holder.run();`,
      `  const key = 'w1';`,
      `  return view;`,
      `}`,
      ``,
    ].join('\n'),
  );
  const typed = tsc();
  expect(typed.status, `strict-P1 must be valid TypeScript:\n${typed.stdout}${typed.stderr}`).toBe(0);
  const out = 'dist-strict-p1-prod';
  const refusedBuild = buildStrict(out);
  expect(refusedBuild.status, `strict-P1 (prod) must refuse:\n${refusedBuild.output}`).not.toBe(0);
  expect(refusedBuild.output, `strict-P1 (prod) must report SIDE_EFFECT:\n${refusedBuild.output}`).toContain('SIDE_EFFECT');
  expect(refusedBuild.output, `strict-P1 (prod) must name the broken proof:\n${refusedBuild.output}`).toContain(
    'temporal dead zone',
  );
  expect(existsSync(join(consumer, out)) && dist(out).includes('Ready'), 'strict-P1 (prod) shipped the page').toBe(false);
  resetArtifacts();
});

test('round 13 strict-P2: an independent same-named method keeps both lanes green', async () => {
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
      `  const holder = { render() { return 'safe'; } };`,
      `  const note = holder.render();`,
      `  const key = 'w1';`,
      `  return <main title={note}>{render()}</main>;`,
      `}`,
      ``,
    ].join('\n'),
  );
  const typed = tsc();
  expect(typed.status, `strict-P2 must be valid TypeScript:\n${typed.stdout}${typed.stderr}`).toBe(0);
  const prod = buildStrict('dist-strict-p2-prod');
  expect(prod.status, `strict-P2 (prod) must build:\n${prod.output}`).toBe(0);
  const e2e = buildStrict('dist-strict-p2-e2e', { PE_TESTIDS: 'on' });
  expect(e2e.status, `strict-P2 (e2e) must build:\n${e2e.output}`).toBe(0);
  const production = await readLane('dist-strict-p2-prod');
  expect(production.errors, 'strict-P2: production page errors').toEqual([]);
  expect(production.stamped, 'strict-P2: production carries no attribute').toBe(0);
  expect(production.title, 'strict-P2: production renders the independent member').toBe('safe');
  expect(production.text, 'strict-P2: production renders the closure').toContain('Ready');
  const e2eLane = await readLane('dist-strict-p2-e2e');
  expect(e2eLane.errors, 'strict-P2: E2E page errors').toEqual([]);
  expect(e2eLane.values, 'strict-P2: the E2E lane keeps the stamp').toEqual(['app-retry-w1']);
  expect(e2eLane.title).toBe('safe');
  expect(e2eLane.text).toContain('Ready');
  resetArtifacts();
});

/**
 * The ordinary scenario stays the release gate: static and dynamic stamps, a
 * real click in both lanes, a byte-stable registry and `check` catching drift.
 */
test('round 13 ordinary: stamps, a click and a stable registry in both lanes', async () => {
  test.setTimeout(600_000);
  const ordinary = [
    `import { useState } from 'react';`,
    ``,
    `export default function App() {`,
    `  const [count, setCount] = useState(0);`,
    `  const row = 'r1';`,
    `  return (`,
    `    <main {...testIdProps('watchlist.root')} title="ordinary">`,
    `      <h1>{count}</h1>`,
    `      <button {...testIdProps('watchlist.row', row)} onClick={() => setCount((value) => value + 1)}>add</button>`,
    `    </main>`,
    `  );`,
    `}`,
    ``,
  ].join('\n');
  write(ordinary);
  const typed = tsc();
  expect(typed.status, `tsc (ordinary) failed:\n${typed.stdout}${typed.stderr}`).toBe(0);
  expect(cli('generate', '--macro', '--out', 'generated/registry.ts').status).toBe(0);
  const firstRegistry = readFileSync(registryFile(), 'utf8');
  expect(cli('generate', '--macro', '--out', 'generated/registry.ts').status).toBe(0);
  expect(readFileSync(registryFile(), 'utf8'), 'the generated registry is byte-stable').toBe(firstRegistry);
  expect(cli('check', '--macro', '--out', 'generated/registry.ts').status, 'check accepts the committed registry').toBe(0);
  const prod = buildMacro('dist-ordinary-prod');
  expect(prod.status, `ordinary production build failed:\n${prod.output}`).toBe(0);
  const e2e = buildMacro('dist-ordinary-e2e', { PE_TESTIDS: 'on' });
  expect(e2e.status, `ordinary E2E build failed:\n${e2e.output}`).toBe(0);
  const production = await readLane('dist-ordinary-prod', 'button');
  expect(production.errors, 'ordinary production page errors').toEqual([]);
  expect(production.stamped, 'ordinary production carries no attribute').toBe(0);
  expect(production.text, 'the click behaves the same in production').toContain('1');
  const e2eLane = await readLane('dist-ordinary-e2e', 'button');
  expect(e2eLane.errors, 'ordinary E2E page errors').toEqual([]);
  expect(e2eLane.values.sort(), 'the static and dynamic stamps are exact').toEqual([
    'pe1.watchlist.root',
    'pe1.watchlist.row@2:r1',
  ]);
  expect(e2eLane.text, 'the click behaves the same in the E2E lane').toBe(production.text);
  // Drift: a new stamp the committed registry does not know is exit 1.
  write(ordinary.replace(`<h1>{count}</h1>`, `<h1>{count}</h1>\n      <p {...testIdProps('watchlist.extra')}>extra</p>`));
  const drifted = cli('check', '--macro', '--out', 'generated/registry.ts');
  expect(drifted.status, `check must exit 1 on drift:\n${drifted.stdout}${drifted.stderr}`).toBe(1);
  expect(drifted.stdout + drifted.stderr).toContain('OUT_OF_DATE');
  write(ordinary);
  expect(cli('check', '--macro', '--out', 'generated/registry.ts').status, 'the restored tree is clean again').toBe(0);
  resetArtifacts();
});
