/**
 * Round-12 reproductions, repeated from a FRESH tarball.
 *
 * Four shapes let the analyzer lose the object a JSX spread reads, so a
 * production build finished green while the artifact carried a runtime-built
 * `data-testid`: a tuple member replaced before the spread argument, a member
 * under a computed name, a destructured member, and a chain longer than the
 * walk followed. One shape was the mirror image - a write into an independent
 * dictionary refused a spread that reads `props` - and three strict-lane
 * guards proved a value the browser never saw.
 *
 * Every case runs the whole consumer pipeline: `tsc`, `generate --macro`,
 * `check --macro`, a stripping build and the `PE_TESTIDS=on` build. A refused
 * build leaves no artifact, so the browser oracle runs on the controls: the
 * production DOM carries no test attribute and the E2E lane carries exactly
 * the stamps, with the same text after the same click in both lanes.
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

/** The legacy lane the three guard defects belong to. */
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
  '<!doctype html>\n<html>\n  <head><meta charset="utf-8" /><title>round12</title></head>\n  <body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body>\n</html>\n';

const MAIN_SOURCE = [
  `import { createRoot } from 'react-dom/client';`,
  `import App from './App';`,
  ``,
  `createRoot(document.getElementById('root')!).render(<App />);`,
  ``,
].join('\n');

const ENV_DTS = '/// <reference types="@playwright-elements/testids/macro" />\n';

/**
 * A macro app whose `setup` runs at module scope, followed by the element that
 * spreads `props` and the stamp. Every refused shape replaces this whole file.
 */
const macroApp = (setup: readonly string[], element = `<main {...props} {...testIdProps('watchlist.root')}>Hello</main>`): string =>
  [...setup, ``, `export default function App() {`, `  return ${element};`, `}`, ``].join('\n');

const KEY_LINE = `const key = ${RUNTIME_KEY};`;

/** Serves a built lane from disk, like the release-candidate smoke test. */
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

test('round 12: every reproduction holds when installed from a fresh tarball', async () => {
  test.setTimeout(1_800_000);
  const work = mkdtempSync(join(tmpdir(), 'pe-round12-'));
  try {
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
    const consumer = join(work, 'consumer');
    mkdirSync(consumer, { recursive: true });
    writeFileSync(join(consumer, 'package.json'), JSON.stringify({ name: 'round12-consumer', private: true, type: 'module' }));
    const install = spawnSync('npm', ['install', '--no-audit', '--no-fund', '--loglevel=error', tarball], {
      cwd: consumer,
      encoding: 'utf8',
      timeout: 300_000,
      shell: process.platform === 'win32',
      windowsHide: true,
    });
    expect(install.status, `npm install failed:\n${install.stderr}${install.stdout}`).toBe(0);
    const installed = join(consumer, 'node_modules/@playwright-elements/testids');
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

    const appFile = join(consumer, 'src/App.tsx');
    const tsconfigFile = join(consumer, 'tsconfig.json');
    const registryFile = join(consumer, 'generated/registry.ts');
    const tsc = (): SpawnSyncReturns<string> =>
      spawnSync(process.execPath, [join(consumer, 'node_modules/typescript/bin/tsc'), '--noEmit', '-p', tsconfigFile], {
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
    const vite = (out: string, config: string, env: { PE_TESTIDS?: string } = {}) => {
      const childEnv: NodeJS.ProcessEnv = { ...process.env, ...env };
      if (!env.PE_TESTIDS) delete childEnv.PE_TESTIDS;
      delete childEnv.NODE_ENV;
      const result = spawnSync(
        process.execPath,
        [join(consumer, 'node_modules/vite/bin/vite.js'), 'build', '--config', config, '--outDir', out, '--emptyOutDir'],
        { cwd: consumer, encoding: 'utf8', env: childEnv, timeout: 180_000 },
      );
      const spawnFailure = result.error ? `\nspawn failed: ${result.error.message}` : '';
      return { status: result.status ?? -1, output: (result.stderr ?? '') + (result.stdout ?? '') + spawnFailure };
    };
    const build = (out: string, lane: { PE_TESTIDS?: string } = {}, config = 'vite.config.ts') => vite(out, config, lane);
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
      writeFileSync(appFile, source);
    };
    const restore = (): void => {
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

    // 4. P1: four routes into a write, each refused by every entry point.
    const accepted = macroApp([KEY_LINE, `const props: Record<string, string> = { title: 'safe' };`], `<main {...props} {...testIdProps('watchlist.root')}>Hello</main>`);
    write(accepted);
    const typed = tsc();
    expect(typed.status, `tsc failed:\n${typed.stdout}${typed.stderr}`).toBe(0);
    const generated = cli('generate', '--macro', '--out', 'generated/registry.ts');
    expect(generated.status, `generate --macro failed:\n${generated.stdout}${generated.stderr}`).toBe(0);
    const registryBytes = readFileSync(registryFile, 'utf8');
    expect(registryBytes).toContain('root: stampId("watchlist.root")');
    const checked = cli('check', '--macro', '--out', 'generated/registry.ts');
    expect(checked.status, `check --macro failed:\n${checked.stdout}${checked.stderr}`).toBe(0);

    const mutants: [string, string][] = [
      [
        'replaced-tuple',
        macroApp([
          KEY_LINE,
          `const props: Record<string, string> = { title: 'safe' };`,
          `function decorate(obj: Record<string, string>, name: string) { obj[name] = 'updated-tuple'; }`,
          `const args: [Record<string, string>, string] = [{}, key];`,
          `args[0] = props;`,
          `decorate(...args);`,
        ]),
      ],
      [
        'computed-container',
        macroApp([
          KEY_LINE,
          `const props: Record<string, string> = { title: 'safe' };`,
          `const slot = document.documentElement.dataset.slot ?? 'wrapped';`,
          `const holder = { [slot]: { props } };`,
          `holder[slot].props[key] = 'nested-computed';`,
        ]),
      ],
      [
        'destructured-member',
        macroApp([
          KEY_LINE,
          `const props: Record<string, string> = { title: 'safe' };`,
          `const holder = { props };`,
          `const { props: target } = holder;`,
          `target[key] = 'picked-member';`,
        ]),
      ],
      [
        'deep-container',
        macroApp([
          KEY_LINE,
          `const props: Record<string, string> = { title: 'safe' };`,
          `const page = { layout: { sidebar: { contents: { panel: { view: { attrs: { props } } } } } } };`,
          `page.layout.sidebar.contents.panel.view.attrs.props[key] = 'deep-container';`,
        ]),
      ],
    ];
    for (const [label, source] of mutants) {
      write(source);
      const mutantTyped = tsc();
      expect(mutantTyped.status, `${label} must still be valid TypeScript:\n${mutantTyped.stdout}${mutantTyped.stderr}`).toBe(0);
      // The CLI refuses before writing: the registry the control generated is
      // still byte-identical, and `check` reports the same verdict.
      for (const command of ['generate', 'check'] as const) {
        const run = cli(command, '--macro', '--out', 'generated/registry.ts');
        expect(run.status, `${label}: ${command} --macro must exit 2:\n${run.stdout}${run.stderr}`).toBe(2);
        expect(run.stdout + run.stderr, `${label}: ${command} must report UNSAFE_SPREAD`).toContain('UNSAFE_SPREAD');
        expect(run.stdout + run.stderr, `${label}: ${command} needs coordinates`).toMatch(/App\.tsx:\d+:\d+/);
      }
      expect(readFileSync(registryFile, 'utf8'), `${label}: a refused generate must not touch the registry`).toBe(registryBytes);
      for (const lane of ['prod', 'e2e'] as const) {
        const out = `dist-bad-${label}-${lane}`;
        const result = build(out, lane === 'e2e' ? { PE_TESTIDS: 'on' } : {});
        expect(result.status, `${label} (${lane}) must fail:\n${result.output}`).not.toBe(0);
        refused(`${label} (${lane})`, result.output, out, ['UNSAFE_SPREAD']);
      }
      write(accepted);
    }

    // 5. The positive control for the mutable tuple: the same `args[0] = props`
    //    replacement, a callee that spells the key it writes.
    write(
      macroApp([
        `import { omitTestIdAttribute } from '@playwright-elements/testids/strippable';`,
        KEY_LINE,
        `const props: Record<string, string> = { title: 'safe' };`,
        `function decorate(obj: Record<string, string>, name: string) { obj.title = 'safe-update'; void name; }`,
        `const args: [Record<string, string>, string] = [{}, key];`,
        `args[0] = props;`,
        `decorate(...args);`,
      ], `<main {...omitTestIdAttribute(props)} {...testIdProps('watchlist.root')}>{props.title}</main>`),
    );
    const controlTyped = tsc();
    expect(controlTyped.status, `tsc (control) failed:\n${controlTyped.stdout}${controlTyped.stderr}`).toBe(0);
    expect(cli('generate', '--macro', '--out', 'generated/registry.ts').status).toBe(0);
    expect(cli('check', '--macro', '--out', 'generated/registry.ts').status).toBe(0);
    const controlProd = build('dist-control-prod');
    expect(controlProd.status, `control production build failed:\n${controlProd.output}`).toBe(0);
    const controlE2e = build('dist-control-e2e', { PE_TESTIDS: 'on' });
    expect(controlE2e.status, `control E2E build failed:\n${controlE2e.output}`).toBe(0);
    expect(dist('dist-control-prod').includes('data-testid'), 'the control ships no attribute').toBe(false);

    // 6. P2: a write into an independent dictionary must not refuse the spread.
    const dictionaries: [string, string][] = [
      [
        'dictionary-index',
        macroApp([
          `const props: Record<string, string> = { title: 'safe' };`,
          `const locale = document.documentElement.dataset.locale ?? 'en';`,
          `const token = document.documentElement.dataset.token ?? 'greeting';`,
          `const dictionaries: Record<string, Record<string, string>> = { en: { greeting: 'Before' } };`,
          `dictionaries[locale][token] = 'After';`,
        ], `<main {...props} {...testIdProps('watchlist.root')}>{dictionaries.en.greeting}</main>`),
      ],
      [
        'dictionary-literal',
        macroApp([
          `const props: Record<string, string> = { title: 'safe' };`,
          `const locale = document.documentElement.dataset.locale ?? 'en';`,
          `const dictionaries = { [locale]: { greeting: 'Before' } };`,
          `function update(input: Record<string, { greeting: string }>) { input.en.greeting = 'After'; }`,
          `update(dictionaries);`,
        ], `<main {...props} {...testIdProps('watchlist.root')}>{dictionaries.en.greeting}</main>`),
      ],
    ];
    const readLane = async (
      browser: Browser,
      dir: string,
      click?: string,
    ): Promise<{ stamped: number; values: string[]; title: string | null; text: string; errors: string[] }> => {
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
          // The click is observed through the DOM it changes, not a timer.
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

    const browser: Browser = await chromium.launch();
    try {
      const controlProduction = await readLane(browser, 'dist-control-prod');
      expect(controlProduction.errors, 'control production page errors').toEqual([]);
      expect(controlProduction.stamped, 'the control production DOM carries no attribute').toBe(0);
      // The callee writes the key it spells, so the value it writes is what
      // the production DOM renders - the tuple replacement is not the point.
      expect(controlProduction.title, 'production keeps the ordinary props').toBe('safe-update');
      expect(controlProduction.text, 'production renders the written value').toContain('safe-update');
      const controlE2eLane = await readLane(browser, 'dist-control-e2e');
      expect(controlE2eLane.errors, 'control E2E page errors').toEqual([]);
      expect(controlE2eLane.values).toEqual(['pe1.watchlist.root']);
      expect(controlE2eLane.title).toBe(controlProduction.title);
      expect(controlE2eLane.text).toBe(controlProduction.text);

      restore();
      for (const [label, source] of dictionaries) {
        write(source);
        const variantTyped = tsc();
        expect(variantTyped.status, `${label} must be valid TypeScript:\n${variantTyped.stdout}${variantTyped.stderr}`).toBe(0);
        const variantGenerated = cli('generate', '--macro', '--out', 'generated/registry.ts');
        expect(variantGenerated.status, `${label}: generate must accept the spread:\n${variantGenerated.stdout}${variantGenerated.stderr}`).toBe(0);
        const variantChecked = cli('check', '--macro', '--out', 'generated/registry.ts');
        expect(variantChecked.status, `${label}: check must accept the spread:\n${variantChecked.stdout}${variantChecked.stderr}`).toBe(0);
        const prod = build(`dist-${label}-prod`);
        expect(prod.status, `${label}: production build failed:\n${prod.output}`).toBe(0);
        const e2e = build(`dist-${label}-e2e`, { PE_TESTIDS: 'on' });
        expect(e2e.status, `${label}: E2E build failed:\n${e2e.output}`).toBe(0);
        const production = await readLane(browser, `dist-${label}-prod`);
        expect(production.errors, `${label}: production page errors`).toEqual([]);
        expect(production.stamped, `${label}: production carries no attribute`).toBe(0);
        expect(production.title, `${label}: production keeps the ordinary props`).toBe('safe');
        expect(production.text, `${label}: production renders the dictionary update`).toContain('After');
        const e2eLane = await readLane(browser, `dist-${label}-e2e`);
        expect(e2eLane.errors, `${label}: E2E page errors`).toEqual([]);
        expect(e2eLane.values).toEqual(['pe1.watchlist.root']);
        expect(e2eLane.text).toBe(production.text);
        restore();
      }

      // 7. The documented escape hatch: an unprovable spread the app has to
      //    forward goes through the verified helper, which strips the reserved
      //    key in production and passes the props through in the E2E lane.
      const escapes: [string, string][] = [
        [
          'escape-tuple',
          macroApp([
            `import { omitTestIdAttribute } from '@playwright-elements/testids/strippable';`,
            KEY_LINE,
            `const props: Record<string, string> = { title: 'safe' };`,
            `function decorate(obj: Record<string, string>, name: string) { obj[name] = 'updated-tuple'; }`,
            `const args: [Record<string, string>, string] = [{}, key];`,
            `args[0] = props;`,
            `decorate(...args);`,
          ], `<main {...omitTestIdAttribute(props)} {...testIdProps('watchlist.root')}>{props.title}</main>`),
        ],
        [
          'escape-computed',
          macroApp([
            `import { omitTestIdAttribute } from '@playwright-elements/testids/strippable';`,
            KEY_LINE,
            `const props: Record<string, string> = { title: 'safe' };`,
            `const slot = document.documentElement.dataset.slot ?? 'wrapped';`,
            `const holder = { [slot]: { props } };`,
            `holder[slot].props[key] = 'nested-computed';`,
          ], `<main {...omitTestIdAttribute(props)} {...testIdProps('watchlist.root')}>{props.title}</main>`),
        ],
        [
          'escape-destructured',
          macroApp([
            `import { omitTestIdAttribute } from '@playwright-elements/testids/strippable';`,
            KEY_LINE,
            `const props: Record<string, string> = { title: 'safe' };`,
            `const holder = { props };`,
            `const { props: target } = holder;`,
            `target[key] = 'picked-member';`,
          ], `<main {...omitTestIdAttribute(props)} {...testIdProps('watchlist.root')}>{props.title}</main>`),
        ],
      ];
      for (const [label, source] of escapes) {
        write(source);
        const escapeTyped = tsc();
        expect(escapeTyped.status, `${label} must be valid TypeScript:\n${escapeTyped.stdout}${escapeTyped.stderr}`).toBe(0);
        const escapeGenerated = cli('generate', '--macro', '--out', 'generated/registry.ts');
        expect(escapeGenerated.status, `${label}: generate failed:\n${escapeGenerated.stdout}${escapeGenerated.stderr}`).toBe(0);
        expect(cli('check', '--macro', '--out', 'generated/registry.ts').status, `${label}: check drifted`).toBe(0);
        const prod = build(`dist-${label}-prod`);
        expect(prod.status, `${label}: production build failed:\n${prod.output}`).toBe(0);
        const e2e = build(`dist-${label}-e2e`, { PE_TESTIDS: 'on' });
        expect(e2e.status, `${label}: E2E build failed:\n${e2e.output}`).toBe(0);
        const production = await readLane(browser, `dist-${label}-prod`);
        expect(production.errors, `${label}: production page errors`).toEqual([]);
        expect(production.stamped, `${label}: production carries no attribute`).toBe(0);
        expect(production.title, `${label}: production keeps the ordinary props`).toBe('safe');
        const e2eLane = await readLane(browser, `dist-${label}-e2e`);
        expect(e2eLane.errors, `${label}: E2E page errors`).toEqual([]);
        expect(e2eLane.values, `${label}: the E2E lane keeps the stamp`).toEqual(['pe1.watchlist.root']);
        expect(e2eLane.text).toBe(production.text);
        restore();
      }

      // 8. The strict lane's three open defects: a production build used to
      //    pass while the E2E lane threw at render time. Production refuses
      //    now and names the reason the guard does not hold; the E2E lane keeps
      //    the stamp (that is its contract), so the page still shows the throw
      //    the refused production build would have shipped.
      const strictCases: [string, string, string, string][] = [
        [
          'strict-destructured-key',
          [
            `import { defineTestId, testIdProps } from '@playwright-elements/testids';`,
            ``,
            `const retryId = defineTestId('app.retry', { type: 'factory' });`,
            ``,
            // The key is a destructured prop: JSX passes ONE props object, and
            // a plain parameter would be read as that object (`key` is
            // React's reserved element prop on top of it).
            `export default function App({ id = 'w1' }: { id?: string }) {`,
            `  if (!id.trim()) throw new Error('empty');`,
            `  [id] = [document.documentElement.dataset.key ?? ''];`,
            `  return <h1 {...testIdProps(retryId(id))}>Ready</h1>;`,
            `}`,
            ``,
          ].join('\n'),
          'reassignable',
          // The factory is the first thing that sees the empty key the guard
          // let through; the codec never runs.
          'key must be a non-empty string',
        ],
        [
          'strict-shadowed-number',
          [
            `import { defineTestId, testIdProps } from '@playwright-elements/testids';`,
            `import { ids, keys } from './testIds/registry.generated';`,
            ``,
            `export const retryId = defineTestId('app.retry', { type: 'factory', keyCodec: ['string', 'number'] });`,
            `const Number = { isFinite(_value: number) { return true; } };`,
            ``,
            `export default function App() {`,
            `  const value = globalThis.Number('bad');`,
            `  if (!Number.isFinite(value)) throw new Error('invalid');`,
            `  const key = keys.app.retry('w1', value);`,
            `  return <h1 {...testIdProps(ids.app.retry(key))}>Ready</h1>;`,
            `}`,
            ``,
          ].join('\n'),
          'finiteness cannot be proven',
          'Invalid test ID key segment',
        ],
        [
          'strict-member-call',
          [
            `import { defineTestId, testIdProps } from '@playwright-elements/testids';`,
            ``,
            `const retryId = defineTestId('app.retry', { type: 'factory' });`,
            ``,
            `export default function App() {`,
            `  function render() {`,
            `    return <h1 {...testIdProps(retryId(key))}>Ready</h1>;`,
            `  }`,
            `  const holder = { render };`,
            `  const view = holder.render();`,
            `  const key = 'w1';`,
            `  return view;`,
            `}`,
            ``,
          ].join('\n'),
          'temporal dead zone',
          // The build minifies, so the binding's name is not stable: the V8
          // message's tail is.
          'before initialization',
        ],
      ];
      for (const [label, source, reason, runtime] of strictCases) {
        write(source);
        // The codec fixture reads `keys.app.retry` from the generated registry:
        // a composite key is typed there, not on the runtime factory.
        const strictRegistry = cli('generate');
        expect(strictRegistry.status, `${label}: generate failed:\n${strictRegistry.stdout}${strictRegistry.stderr}`).toBe(0);
        const strictTyped = tsc();
        expect(strictTyped.status, `${label} must be valid TypeScript:\n${strictTyped.stdout}${strictTyped.stderr}`).toBe(0);
        // The production lane is the gate: it strips the stamp, so it owes the
        // proof, and it refuses instead of shipping a page that breaks in E2E.
        const out = `dist-${label}-prod`;
        const refusedBuild = build(out, {}, 'vite.strict.config.ts');
        expect(refusedBuild.status, `${label} (prod) must refuse:\n${refusedBuild.output}`).not.toBe(0);
        expect(refusedBuild.output, `${label} (prod) must report SIDE_EFFECT:\n${refusedBuild.output}`).toContain('SIDE_EFFECT');
        expect(refusedBuild.output, `${label} (prod) must name the broken proof:\n${refusedBuild.output}`).toContain(reason);
        expect(existsSync(join(consumer, out)) && dist(out).includes('Ready'), `${label} (prod) shipped the page`).toBe(false);
        // The E2E lane keeps the stamp and rewrites nothing, so the throw is
        // still there - and that is exactly what the refused production build
        // would have shipped to the people who run it.
        const e2eBuild = build(`dist-${label}-e2e`, { PE_TESTIDS: 'on' }, 'vite.strict.config.ts');
        expect(e2eBuild.status, `${label} (e2e) builds by contract:\n${e2eBuild.output}`).toBe(0);
        const brokenPage = await readLane(browser, `dist-${label}-e2e`);
        expect(brokenPage.errors.join('\n'), `${label}: the E2E lane shows the throw`).toContain(runtime);
        restore();
      }

      // 9. The ordinary scenario: a static stamp, a dynamic stamp and a click,
      //    in both lanes, with the generated registry stable across runs and
      //    `check` catching a drift.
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
      const ordinaryTyped = tsc();
      expect(ordinaryTyped.status, `tsc (ordinary) failed:\n${ordinaryTyped.stdout}${ordinaryTyped.stderr}`).toBe(0);
      expect(cli('generate', '--macro', '--out', 'generated/registry.ts').status).toBe(0);
      const firstRegistry = readFileSync(registryFile, 'utf8');
      expect(cli('generate', '--macro', '--out', 'generated/registry.ts').status).toBe(0);
      expect(readFileSync(registryFile, 'utf8'), 'the generated registry is byte-stable').toBe(firstRegistry);
      expect(cli('check', '--macro', '--out', 'generated/registry.ts').status, 'check accepts the committed registry').toBe(0);
      const ordinaryProd = build('dist-ordinary-prod');
      expect(ordinaryProd.status, `ordinary production build failed:\n${ordinaryProd.output}`).toBe(0);
      const ordinaryE2e = build('dist-ordinary-e2e', { PE_TESTIDS: 'on' });
      expect(ordinaryE2e.status, `ordinary E2E build failed:\n${ordinaryE2e.output}`).toBe(0);
      const ordinaryProduction = await readLane(browser, 'dist-ordinary-prod', 'button');
      expect(ordinaryProduction.errors, 'ordinary production page errors').toEqual([]);
      expect(ordinaryProduction.stamped, 'ordinary production carries no attribute').toBe(0);
      expect(ordinaryProduction.text, 'the click behaves the same in production').toContain('1');
      const ordinaryE2eLane = await readLane(browser, 'dist-ordinary-e2e', 'button');
      expect(ordinaryE2eLane.errors, 'ordinary E2E page errors').toEqual([]);
      expect(ordinaryE2eLane.values.sort(), 'the static and dynamic stamps are exact').toEqual([
        'pe1.watchlist.root',
        'pe1.watchlist.row@2:r1',
      ]);
      expect(ordinaryE2eLane.text, 'the click behaves the same in the E2E lane').toBe(ordinaryProduction.text);
      // Drift: a new stamp the committed registry does not know is exit 1.
      write(ordinary.replace(`<h1>{count}</h1>`, `<h1>{count}</h1>\n      <p {...testIdProps('watchlist.extra')}>extra</p>`));
      const drifted = cli('check', '--macro', '--out', 'generated/registry.ts');
      expect(drifted.status, `check must exit 1 on drift:\n${drifted.stdout}${drifted.stderr}`).toBe(1);
      expect(drifted.stdout + drifted.stderr).toContain('OUT_OF_DATE');
      write(ordinary);
      expect(cli('check', '--macro', '--out', 'generated/registry.ts').status, 'the restored tree is clean again').toBe(0);
    } finally {
      await browser.close();
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
