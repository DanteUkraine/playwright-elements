/**
 * Round-9 reproductions, repeated from a FRESH tarball.
 *
 * Three defects were confirmed on the release candidate: a spread object could
 * reach a callee at a position the analysis never looked at (a second argument,
 * a tuple spread, a container member, a method writing `this`), the production
 * audit judged specifier TEXT while Vite resolved the module (a RegExp alias, a
 * virtual module resolved by another plugin), and a write to a DIFFERENT object
 * that happened to share the name `props` refused a provable spread.
 *
 * The oracle is the shipped artifact and the browser, not the source: the
 * production lane must carry no attribute, no stamp value and no stamp call, the
 * E2E lane must carry the expected ones, the same-name module must render the
 * same text in both lanes, `generate`/`check` must accept it, and every
 * unprovable shape must fail its build with the diagnostic that names it - in
 * both lanes, with no artifact left behind.
 */

import { test, expect, chromium, type Browser } from '@playwright/test';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildLane, distText, namesDiagnostic } from './strict-lanes';
import { prepareToolchain } from './toolchain';

const PKG_ROOT = resolve(__dirname, '..');

/** The attribute composed at render time: no literal for an artifact scan. */
const RUNTIME_KEY = `['data', 'testid'].join(document.documentElement.dataset.separator ?? '-')`;

/** The app the round-9 contract is observed on. */
const APP_SOURCE = [
  `import Names from './Names';`,
  `import { omitTestIdAttribute } from '@playwright-elements/testids/strippable';`,
  ``,
  `// Positive control: a statically named write is a use, so the element
// spreads the verified helper and the write itself lands unchanged.`,
  `const props: Record<string, string> = { title: 'initial' };`,
  `props.title = 'updated';`,
  ``,
  `export default function App() {`,
  `  return (`,
  `    <main {...omitTestIdAttribute(props)} {...testIdProps('round9.root')}>`,
  `      <h1>Round 9</h1>`,
  `      <Names />`,
  `    </main>`,
  `  );`,
  `}`,
  ``,
].join('\n');

/**
 * The binding-identity case: a LOCAL `props` written under a composed key is a
 * different object from the module-level one the component spreads. Matching by
 * name refused this build although nothing wrote the spread object.
 */
const NAMES_SOURCE = [
  `const props = { title: 'updated' };`,
  ``,
  `function label(): string {`,
  `  const props: Record<string, string> = {};`,
  `  props[${RUNTIME_KEY}] = 'local-only';`,
  `  return props.title ?? 'same-name';`,
  `}`,
  ``,
  `export default function Names() {`,
  `  return (`,
  `    <section {...props} {...testIdProps('round9.names')}>`,
  `      <span data-probe="names">{label()}</span>`,
  `    </section>`,
  `  );`,
  `}`,
  ``,
].join('\n');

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

/** A RegExp `find`: there is no alias text for the audit to search for. */
const REGEX_ALIAS_CONFIG = VITE_CONFIG.replace(
  '  build: { sourcemap: true },',
  `  resolve: { alias: [{ find: /^@runtime$/, replacement: '@playwright-elements/testids/stamp' }] },\n  build: { sourcemap: true },`,
);

/** A virtual specifier another plugin resolves to the package runtime. */
const VIRTUAL_CONFIG = [
  `import { defineConfig, type Plugin } from 'vite';`,
  `import react from '@vitejs/plugin-react';`,
  `import { testIdsPlugin } from '@playwright-elements/testids/vite';`,
  ``,
  `const virtualRuntime = (): Plugin => ({`,
  `  name: 'virtual-stamp-runtime',`,
  `  async resolveId(source, importer) {`,
  `    if (source !== 'virtual:stamp-runtime') return null;`,
  `    return this.resolve('@playwright-elements/testids/stamp', importer, { skipSelf: true });`,
  `  },`,
  `});`,
  ``,
  `export default defineConfig({`,
  `  plugins: [testIdsPlugin({ macro: true }), virtualRuntime(), react()],`,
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
  '<!doctype html>\n<html>\n  <head><meta charset="utf-8" /><title>round9</title></head>\n  <body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body>\n</html>\n';

const MAIN_SOURCE = [
  `import { createRoot } from 'react-dom/client';`,
  `import App from './App';`,
  ``,
  `createRoot(document.getElementById('root')!).render(<App />);`,
  ``,
].join('\n');

/** An app module that renders whatever `body` builds into `element`. */
const appWith = (body: readonly string[]): string =>
  [...body, ``, `export default function App() { return <>{element}</>; }`, ``].join('\n');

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

test('round 9: every reproduction holds when installed from a fresh tarball', async () => {
  test.setTimeout(900_000);
  const work = mkdtempSync(join(tmpdir(), 'pe-round9-'));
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

    // 2. a clean consumer with the tarball installed, then the shared toolchain.
    const consumer = join(work, 'consumer');
    mkdirSync(consumer, { recursive: true });
    writeFileSync(join(consumer, 'package.json'), JSON.stringify({ name: 'round9-consumer', private: true, type: 'module' }));
    const install = spawnSync('npm', ['install', '--no-audit', '--no-fund', '--loglevel=error', tarball], {
      cwd: consumer,
      encoding: 'utf8',
      timeout: 300_000,
      shell: process.platform === 'win32',
      windowsHide: true,
    });
    expect(install.status, `npm install <tarball> failed:\n${install.stderr}${install.stdout}`).toBe(0);
    const installed = join(consumer, 'node_modules/@playwright-elements/testids');
    const kept = join(work, 'installed-testids');
    cpSync(installed, kept, { recursive: true, dereference: true });
    rmSync(join(consumer, 'node_modules/@playwright-elements'), { recursive: true, force: true });
    cpSync(join(prepareToolchain(), 'node_modules'), join(consumer, 'node_modules'), { recursive: true });
    rmSync(installed, { recursive: true, force: true });
    cpSync(kept, installed, { recursive: true, dereference: true });

    // 3. the app the round-9 contract is observed on.
    mkdirSync(join(consumer, 'src'), { recursive: true });
    writeFileSync(join(consumer, 'tsconfig.json'), TSCONFIG);
    writeFileSync(join(consumer, 'index.html'), INDEX_HTML);
    writeFileSync(join(consumer, 'vite.config.ts'), VITE_CONFIG);
    writeFileSync(join(consumer, 'src/vite-env.d.ts'), '/// <reference types="@playwright-elements/testids/macro" />\n');
    writeFileSync(join(consumer, 'src/main.tsx'), MAIN_SOURCE);
    writeFileSync(join(consumer, 'src/App.tsx'), APP_SOURCE);
    writeFileSync(join(consumer, 'src/Names.tsx'), NAMES_SOURCE);

    const appFile = join(consumer, 'src/App.tsx');
    const configFile = join(consumer, 'vite.config.ts');
    const tsconfigFile = join(consumer, 'tsconfig.json');
    const tsc = (...args: string[]): SpawnSyncReturns<string> =>
      spawnSync(process.execPath, [join(consumer, 'node_modules/typescript/bin/tsc'), '--noEmit', '-p', tsconfigFile, ...args], {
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
    const build = (out: string, env: { PE_TESTIDS?: string } = {}) => buildLane(consumer, out, env);
    const restore = (): void => {
      writeFileSync(appFile, APP_SOURCE);
      writeFileSync(join(consumer, 'src/Names.tsx'), NAMES_SOURCE);
      writeFileSync(configFile, VITE_CONFIG);
      writeFileSync(tsconfigFile, TSCONFIG);
      rmSync(join(consumer, 'src/virtual.d.ts'), { force: true });
      rmSync(join(consumer, 'generated'), { recursive: true, force: true });
    };

    // 4. the project is valid TypeScript, and the CLI accepts it: the same-name
    // local object is a different binding, so `generate` and `check` stay green.
    const typed = tsc();
    expect(typed.status, `tsc failed:\n${typed.stdout}${typed.stderr}`).toBe(0);
    const generated = cli('generate', '--macro', '--out', 'generated/registry.ts');
    expect(generated.status, `generate --macro failed:\n${generated.stdout}${generated.stderr}`).toBe(0);
    expect(readFileSync(join(consumer, 'generated/registry.ts'), 'utf8')).toContain('root: stampId("round9.root")');
    const checked = cli('check', '--macro', '--out', 'generated/registry.ts');
    expect(checked.status, `check --macro failed:\n${checked.stdout}${checked.stderr}`).toBe(0);

    // 5. both lanes build, and the artifact decides what shipped.
    const prod = build('dist-prod');
    expect(prod.status, `production build failed:\n${prod.output}`).toBe(0);
    const e2e = build('dist-e2e', { PE_TESTIDS: 'on' });
    expect(e2e.status, `E2E build failed:\n${e2e.output}`).toBe(0);
    const prodText = distText(consumer, 'dist-prod');
    for (const token of ['data-testid', 'pe1.', 'stampProps', 'round9.']) {
      expect(prodText.includes(token), `production artifact contains ${token}`).toBe(false);
    }
    const e2eText = distText(consumer, 'dist-e2e');
    for (const token of ['pe1.', 'stampProps', 'round9.root', 'round9.names']) {
      expect(e2eText, `E2E artifact carries ${token}`).toContain(token);
    }

    // 6. the browser sees the same component with the same text in both lanes.
    const browser: Browser = await chromium.launch();
    const readLane = async (
      dir: string,
    ): Promise<{ stamped: number; values: string[]; probes: string[]; title: string | null; errors: string[] }> => {
      const { server, port } = await serveDir(join(consumer, dir));
      const page = await browser.newPage();
      const errors: string[] = [];
      page.on('pageerror', (error) => errors.push(error.message));
      try {
        await page.goto(`http://127.0.0.1:${port}/`);
        await page.waitForFunction(() => (document.getElementById('root')?.childElementCount ?? 0) > 0, undefined, {
          timeout: 15_000,
        });
        const stamped = await page.evaluate(() => document.querySelectorAll('[data-testid]').length);
        const values = await page.evaluate(() =>
          [...document.querySelectorAll('[data-testid]')].map((element) => element.getAttribute('data-testid') ?? ''),
        );
        const probes = await page.evaluate(() =>
          [...document.querySelectorAll('[data-probe]')].map((element) => element.textContent ?? ''),
        );
        const title = await page.evaluate(() => document.querySelector('main')?.getAttribute('title') ?? null);
        return { stamped, values, probes, title, errors };
      } finally {
        await page.close();
        server.close();
      }
    };
    try {
      const production = await readLane('dist-prod');
      expect(production.errors, 'production page errors').toEqual([]);
      expect(production.stamped, 'production DOM carries no test attribute').toBe(0);
      expect(production.values).toEqual([]);
      // The positive control survived: the statically named write landed, and the
      // same-name module rendered its own text without the attribute appearing.
      expect(production.title).toBe('updated');
      expect(production.probes).toEqual(['same-name']);

      const e2eLane = await readLane('dist-e2e');
      expect(e2eLane.errors, 'E2E page errors').toEqual([]);
      expect(e2eLane.probes, 'the two lanes render the same text').toEqual(production.probes);
      expect(e2eLane.title).toBe('updated');
      expect(e2eLane.values.sort()).toEqual(['pe1.round9.names', 'pe1.round9.root']);
    } finally {
      await browser.close();
    }

    // 7. every route the object takes into a call, each from the installed
    // package: both lanes refuse it, and no artifact is left behind.
    const fails = (label: string, lane: 'prod' | 'e2e', output: string, code: string): void => {
      expect(output, `${label} (${lane}) must report ${code}:\n${output}`).toContain(code);
      expect(namesDiagnostic(output, [code]), `${label} (${lane}) needs file:line:col:\n${output}`).toBe(true);
      expect(output, `${label} (${lane}) points at the module that must change`).toContain('src/');
    };
    const mutations: [string, string][] = [
      [
        'second-argument',
        appWith([
          `const key = ${RUNTIME_KEY};`,
          `const props: Record<string, string> = { title: 'safe' };`,
          `function decorate(first: Record<string, string>, second: Record<string, string>, name: string) { second[name] = first.title; }`,
          `decorate(props, props, key);`,
          `const element = <main {...props} {...testIdProps('round9.second')}>Hello</main>;`,
        ]),
      ],
      [
        'tuple-spread',
        appWith([
          `const key = ${RUNTIME_KEY};`,
          `const props: Record<string, string> = { title: 'safe' };`,
          `function decorate(obj: Record<string, string>, name: string) { obj[name] = 'spread-argument'; }`,
          `const args = [props, key] as const;`,
          `decorate(...args);`,
          `const element = <main {...props} {...testIdProps('round9.tuple')}>Hello</main>;`,
        ]),
      ],
      [
        'container-member',
        appWith([
          `const key = ${RUNTIME_KEY};`,
          `const props: Record<string, string> = { title: 'safe' };`,
          `const holder = { props };`,
          `holder.props[key] = 'member-alias';`,
          `const element = <main {...props} {...testIdProps('round9.container')}>Hello</main>;`,
        ]),
      ],
      [
        'this-receiver',
        appWith([
          `const key = ${RUNTIME_KEY};`,
          `const props = { title: 'safe', update() { Reflect.set(this, key, 'method-receiver'); } };`,
          `props.update();`,
          `const element = <main {...props} {...testIdProps('round9.receiver')}>Hello</main>;`,
        ]),
      ],
    ];
    for (const [label, source] of mutations) {
      writeFileSync(appFile, source);
      for (const lane of ['prod', 'e2e'] as const) {
        const out = `dist-bad-${label}-${lane}`;
        const result = build(out, lane === 'e2e' ? { PE_TESTIDS: 'on' } : {});
        expect(result.status, `${label} (${lane}) must fail:\n${result.output}`).not.toBe(0);
        fails(label, lane, result.output, 'UNSAFE_SPREAD');
        // Nothing leaked: the refused build wrote no artifact carrying the runtime.
        const text = distText(consumer, out);
        expect(text.includes('data-testid') || text.includes('pe1.'), `${label} (${lane}) left an artifact`).toBe(false);
      }
      restore();
    }

    // 8. the runtime reached through a RegExp alias: the production audit has to
    // judge the RESOLVED module, not the text of the specifier.
    writeFileSync(tsconfigFile, `${JSON.stringify(
      {
        ...JSON.parse(TSCONFIG),
        compilerOptions: {
          ...JSON.parse(TSCONFIG).compilerOptions,
          paths: { '@runtime': ['./node_modules/@playwright-elements/testids/lib/stamp'] },
        },
      },
      null,
      2,
    )}\n`);
    writeFileSync(configFile, REGEX_ALIAS_CONFIG);
    writeFileSync(join(consumer, 'src/bridge.ts'), `export { stampId } from '@runtime';\n`);
    writeFileSync(
      appFile,
      appWith([
        `import { stampId } from './bridge';`,
        `const element = <span data-probe="alias">{stampId('review.extra')}</span>;`,
      ]),
    );
    const aliasTyped = tsc();
    expect(aliasTyped.status, `tsc (RegExp alias) failed:\n${aliasTyped.stdout}${aliasTyped.stderr}`).toBe(0);
    const aliasProd = build('dist-alias-prod');
    expect(aliasProd.status, `alias (prod) must fail:\n${aliasProd.output}`).not.toBe(0);
    fails('alias', 'prod', aliasProd.output, 'MACRO_RUNTIME_IMPORT');
    expect(aliasProd.output, 'the diagnostic names the alias').toContain('@runtime');
    expect(aliasProd.output, 'the diagnostic names the re-exporting module').toContain('src/bridge.ts');
    expect(distText(consumer, 'dist-alias-prod').includes('review.extra')).toBe(false);
    // The E2E lane keeps the runtime: the browser reports the same ID the codec
    // computes, so the refusal is about the lane, not about broken code.
    const aliasE2e = build('dist-alias-e2e', { PE_TESTIDS: 'on' });
    expect(aliasE2e.status, `alias (e2e) must build:\n${aliasE2e.output}`).toBe(0);
    expect(distText(consumer, 'dist-alias-e2e')).toContain('review.extra');
    restore();

    // 9. the runtime reached through a virtual module another plugin resolves.
    writeFileSync(configFile, VIRTUAL_CONFIG);
    writeFileSync(
      join(consumer, 'src/virtual.d.ts'),
      `declare module 'virtual:stamp-runtime' {\n  export { stampId } from '@playwright-elements/testids/stamp';\n}\n`,
    );
    writeFileSync(join(consumer, 'src/bridge.ts'), `export { stampId } from "virtual:stamp-runtime";\n`);
    writeFileSync(
      appFile,
      appWith([
        `import { stampId } from './bridge';`,
        `const element = <span data-probe="virtual">{stampId('review.extra')}</span>;`,
      ]),
    );
    const virtualTyped = tsc();
    expect(virtualTyped.status, `tsc (virtual module) failed:\n${virtualTyped.stdout}${virtualTyped.stderr}`).toBe(0);
    const virtualProd = build('dist-virtual-prod');
    expect(virtualProd.status, `virtual (prod) must fail:\n${virtualProd.output}`).not.toBe(0);
    fails('virtual', 'prod', virtualProd.output, 'MACRO_RUNTIME_IMPORT');
    expect(virtualProd.output, 'the diagnostic names the virtual specifier').toContain('virtual:stamp-runtime');
    expect(virtualProd.output, 'the diagnostic names the importing module').toContain('src/bridge.ts');
    expect(distText(consumer, 'dist-virtual-prod').includes('review.extra')).toBe(false);
    const virtualE2e = build('dist-virtual-e2e', { PE_TESTIDS: 'on' });
    expect(virtualE2e.status, `virtual (e2e) must build:\n${virtualE2e.output}`).toBe(0);

    // The E2E lanes of both runtime probes render the ID in the browser.
    const runtimeBrowser: Browser = await chromium.launch();
    try {
      const probeOf = async (dir: string): Promise<string> => {
        const { server, port } = await serveDir(join(consumer, dir));
        const page = await runtimeBrowser.newPage();
        try {
          await page.goto(`http://127.0.0.1:${port}/`);
          await page.waitForFunction(() => document.querySelector('[data-probe]')?.textContent !== '', undefined, {
            timeout: 15_000,
          });
          return await page.evaluate(() => document.querySelector('[data-probe]')?.textContent ?? '');
        } finally {
          await page.close();
          server.close();
        }
      };
      expect(await probeOf('dist-alias-e2e'), 'the alias lane renders the stamp value').toBe('pe1.review.extra');
      expect(await probeOf('dist-virtual-e2e'), 'the virtual lane renders the stamp value').toBe('pe1.review.extra');
    } finally {
      await runtimeBrowser.close();
    }
    restore();
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
