/**
 * Round-8 reproductions, repeated from a FRESH tarball.
 *
 * Every shape here shipped a test attribute (or a broken helper) into a
 * production DOM in the release candidate: a spread object mutated through a
 * call, through `Reflect.set` and through a reassigned key; a TSX module outside
 * every tsconfig whose `props` is shadowed; an optional forwarding call; an own
 * `__proto__`/symbol key lost by the helper's copy; the package runtime reached
 * through a Vite alias; and a `?raw` copy of a module that declares a stamp.
 *
 * The oracle is the shipped artifact and the browser, not the source: the
 * production lane must carry no attribute, no stamp value and no stamp call, the
 * E2E lane must carry the expected ones, the stripped helper must agree with the
 * E2E lane on `Object.hasOwn`, and every unprovable shape must fail its build
 * with the diagnostic that names it. The dev server is driven here too, because
 * the declaration set after editing two files is a runtime fact.
 */

import { test, expect, chromium, type Browser } from '@playwright/test';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createServer as createNetServer } from 'node:net';
import { createServer, type Server } from 'node:http';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildLane, distText, namesDiagnostic } from './strict-lanes';
import { prepareToolchain } from './toolchain';

const PKG_ROOT = resolve(__dirname, '..');

/** The forwarding helper: the copy it makes, a getter, and a shadowed name. */
const HELPER_SOURCE = [
  `import { omitTestIdAttribute } from '@playwright-elements/testids/strippable';`,
  ``,
  `// Composed at runtime: no literal of the attribute may reach the artifact.`,
  `const RESERVED = ['d', 'a', 't', 'a', '-', 't', 'e', 's', 't', 'i', 'd'].reduce((acc, ch) => acc + ch, '');`,
  `const MARK = Symbol('own-marker');`,
  ``,
  `// Own enumerable keys a spread would carry: a symbol, and an own __proto__.`,
  `const props: Record<PropertyKey, unknown> = Object.fromEntries([`,
  `  ['title', 'proto'],`,
  `  ['__proto__', 'proto-marker'],`,
  `  [RESERVED, 'optional-marker'],`,
  `]);`,
  `props[MARK] = 'symbol-marker';`,
  `const forwarded = omitTestIdAttribute(props);`,
  `const copy = String(Object.hasOwn(forwarded, MARK)) + ':' + String(Object.hasOwn(forwarded, '__proto__'));`,
  ``,
  `// A getter is read in BOTH lanes: the E2E lane hands the object to React.`,
  `const withGetter = { get label() { return 'After'; }, title: 'getter' };`,
  `const read = omitTestIdAttribute(withGetter).label;`,
  ``,
  `// A local binding that merely spells the imported alias is never rewritten:`,
  `// the extra arguments the adapter would inject are visible here.`,
  `const local = (...args: unknown[]) => (args.length === 1 ? 'plain' : 'rewritten');`,
  `function shadowed(omitTestIdAttribute: (...args: unknown[]) => string) {`,
  `  return omitTestIdAttribute({ title: 'shadow' });`,
  `}`,
  ``,
  `// Positive control: a statically named write is a use, so the element`,
  `// spreads the verified helper and the write itself lands unchanged.`,
  `const updated: Record<string, string> = { title: 'initial' };`,
  `updated.title = 'updated';`,
  ``,
  `export default function Helper() {`,
  `  return (`,
  `    <div {...testIdProps('round8.helper')}>`,
  `      <span data-probe="copy">{copy}</span>`,
  `      <span data-probe="getter">{read}</span>`,
  `      <span data-probe="shadow">{shadowed(local)}</span>`,
  `      <h3 {...omitTestIdAttribute(updated)} {...testIdProps('round8.updated')}>updated</h3>`,
  `    </div>`,
  `  );`,
  `}`,
  ``,
].join('\n');

const APP_SOURCE = [
  `import Helper from './Helper';`,
  ``,
  `export default function App() {`,
  `  return (`,
  `    <main>`,
  `      <section {...testIdProps('round8.root')}>`,
  `        <h1>Round 8</h1>`,
  `        <Helper />`,
  `      </section>`,
  `    </main>`,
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

const ALIAS_CONFIG = VITE_CONFIG.replace(
  '  build: { sourcemap: true },',
  `  resolve: { alias: { '@stampRuntime': '@playwright-elements/testids/stamp' } },\n  build: { sourcemap: true },`,
);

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
    // `extra/` stays OUTSIDE the program on purpose: the reproduction is a TSX
    // module the bundle carries but no tsconfig includes.
    include: ['src'],
  },
  null,
  2,
)}\n`;

const INDEX_HTML =
  '<!doctype html>\n<html>\n  <head><meta charset="utf-8" /><title>round8</title></head>\n  <body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body>\n</html>\n';

const MAIN_SOURCE = [
  `import { createRoot } from 'react-dom/client';`,
  `import App from './App';`,
  ``,
  `createRoot(document.getElementById('root')!).render(<App />);`,
  ``,
].join('\n');

/** An app module that renders whatever `body` builds into `element`. */
const appWith = (body: readonly string[]): string =>
  [`import Helper from './Helper';`, ...body, ``, `export default function App() { return <>{element}</>; }`, ``].join('\n');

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

interface DevServer {
  request(path: string): Promise<Response>;
  stop(): Promise<void>;
}

/** Starts `vite dev` in the consumer and waits until it answers a request. */
const startDev = async (dir: string): Promise<DevServer> => {
  const port = await new Promise<number>((ready, fail) => {
    const probe = createNetServer();
    probe.on('error', fail);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const free = typeof address === 'object' && address ? address.port : 0;
      probe.close(() => ready(free));
    });
  });
  const env: NodeJS.ProcessEnv = { ...process.env, PE_TESTIDS: 'on' };
  delete env.NODE_ENV;
  const child: ChildProcess = spawn(
    process.execPath,
    [join(dir, 'node_modules/vite/bin/vite.js'), '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
    { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const log: string[] = [];
  child.stdout?.on('data', (chunk: Buffer) => log.push(chunk.toString()));
  child.stderr?.on('data', (chunk: Buffer) => log.push(chunk.toString()));
  const deadline = Date.now() + 30_000;
  for (;;) {
    if (child.exitCode !== null) {
      throw new Error(`vite dev exited with ${child.exitCode} before answering:\n${log.join('')}`);
    }
    try {
      await (await fetch(`http://127.0.0.1:${port}/`)).text();
      break;
    } catch (error) {
      if (Date.now() >= deadline) {
        child.kill('SIGKILL');
        throw new Error(`vite dev did not answer (${String(error)}):\n${log.join('')}`);
      }
    }
    await new Promise((ready) => setTimeout(ready, 50));
  }
  return {
    request: (path: string) => fetch(`http://127.0.0.1:${port}${path}`),
    stop: () =>
      new Promise<void>((done) => {
        if (child.exitCode !== null) {
          done();
          return;
        }
        child.once('exit', () => done());
        child.kill('SIGTERM');
      }),
  };
};

test('round 8: every reproduction holds when installed from a fresh tarball', async () => {
  test.setTimeout(900_000);
  const work = mkdtempSync(join(tmpdir(), 'pe-round8-'));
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
    writeFileSync(join(consumer, 'package.json'), JSON.stringify({ name: 'round8-consumer', private: true, type: 'module' }));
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

    // 3. the app the round-8 contract is observed on.
    mkdirSync(join(consumer, 'src'), { recursive: true });
    writeFileSync(join(consumer, 'tsconfig.json'), TSCONFIG);
    writeFileSync(join(consumer, 'index.html'), INDEX_HTML);
    writeFileSync(join(consumer, 'vite.config.ts'), VITE_CONFIG);
    writeFileSync(join(consumer, 'src/vite-env.d.ts'), '/// <reference types="@playwright-elements/testids/macro" />\n');
    writeFileSync(join(consumer, 'src/main.tsx'), MAIN_SOURCE);
    writeFileSync(join(consumer, 'src/App.tsx'), APP_SOURCE);
    writeFileSync(join(consumer, 'src/Helper.tsx'), HELPER_SOURCE);

    const appFile = join(consumer, 'src/App.tsx');
    const helperFile = join(consumer, 'src/Helper.tsx');
    const configFile = join(consumer, 'vite.config.ts');
    const build = (out: string, env: { PE_TESTIDS?: string } = {}) => buildLane(consumer, out, env);

    // 4. both lanes build, and the artifact decides what shipped.
    const prod = build('dist-prod');
    expect(prod.status, `production build failed:\n${prod.output}`).toBe(0);
    const e2e = build('dist-e2e', { PE_TESTIDS: 'on' });
    expect(e2e.status, `E2E build failed:\n${e2e.output}`).toBe(0);
    const prodText = distText(consumer, 'dist-prod');
    for (const token of ['data-testid', 'pe1.', 'stampProps', 'round8.']) {
      expect(prodText.includes(token), `production artifact contains ${token}`).toBe(false);
    }
    const e2eText = distText(consumer, 'dist-e2e');
    // The E2E lane ships the codec and the PATH table, not a precomputed value:
    // `pe1.` is assembled at runtime by `stampProps`.
    for (const token of ['pe1.', 'stampProps', 'round8.root', 'round8.helper', 'round8.updated']) {
      expect(e2eText, `E2E artifact carries ${token}`).toContain(token);
    }

    // 5. the browser sees the same component with the same text in both lanes.
    const browser: Browser = await chromium.launch();
    try {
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
          const title = await page.evaluate(() => document.querySelector('h3')?.getAttribute('title') ?? null);
          return { stamped, values, probes, title, errors };
        } finally {
          await page.close();
          server.close();
        }
      };

      const production = await readLane('dist-prod');
      expect(production.errors, 'production page errors').toEqual([]);
      expect(production.stamped, 'production DOM carries no test attribute').toBe(0);
      expect(production.values).toEqual([]);
      // The stripped helper agrees with the E2E lane on the object it forwards:
      // an own symbol key and an own `__proto__` key both survive the copy.
      expect(production.probes).toEqual(['true:true', 'After', 'plain']);
      // The positive control: an ordinary statically named write still lands.
      expect(production.title).toBe('updated');

      const e2eLane = await readLane('dist-e2e');
      expect(e2eLane.errors, 'E2E page errors').toEqual([]);
      expect(e2eLane.probes, 'the two lanes render the same text').toEqual(production.probes);
      expect(e2eLane.title).toBe('updated');
      expect(e2eLane.values.sort()).toEqual(['pe1.round8.helper', 'pe1.round8.root', 'pe1.round8.updated']);
    } finally {
      await browser.close();
    }

    // 6. the shapes the analyzer must refuse, each from the installed package.
    const restore = (): void => {
      writeFileSync(appFile, APP_SOURCE);
      writeFileSync(helperFile, HELPER_SOURCE);
      writeFileSync(configFile, VITE_CONFIG);
      rmSync(join(consumer, 'extra'), { recursive: true, force: true });
      rmSync(join(consumer, 'src/Raw.tsx'), { force: true });
      rmSync(join(consumer, 'src/Plain.ts'), { force: true });
    };
    const fails = (label: string, lane: 'prod' | 'e2e', output: string, code: string): void => {
      expect(output, `${label} (${lane}) must report ${code}:\n${output}`).toContain(code);
      expect(namesDiagnostic(output, [code]), `${label} (${lane}) needs file:line:col:\n${output}`).toBe(true);
      expect(output, `${label} (${lane}) points at the module that must change`).toContain('src/');
    };

    // P1.1 — a spread object mutated after its literal: through a mutator whose
    // key is composed, through a call, and through a reassigned `let`.
    const mutations: [string, string][] = [
      [
        'reflect',
        appWith([
          `const attr = ['data', 'testid'].join(document.documentElement.dataset.separator ?? '-');`,
          `const props: Record<string, string> = { title: 'safe' };`,
          `Reflect.set(props, attr, 'reflect-marker');`,
          `const element = <main {...props} {...testIdProps('round8.reflect')}>Hello</main>;`,
        ]),
      ],
      [
        'call',
        appWith([
          `const attr = ['data', 'testid'].join(document.documentElement.dataset.separator ?? '-');`,
          `const props: Record<string, string> = { title: 'safe' };`,
          `function decorate(obj: Record<string, string>, name: string) { obj[name] = 'through-call'; }`,
          `decorate(props, attr);`,
          `const element = <main {...props} {...testIdProps('round8.call')}>Hello</main>;`,
        ]),
      ],
      [
        'letkey',
        appWith([
          `const attr = ['data', 'testid'].join(document.documentElement.dataset.separator ?? '-');`,
          `const props: Record<string, string> = { title: 'safe' };`,
          `let name = 'title';`,
          `name = attr;`,
          `props[name] = 'changed-key';`,
          `const element = <main {...props} {...testIdProps('round8.letkey')}>Hello</main>;`,
        ]),
      ],
    ];
    for (const [label, source] of mutations) {
      writeFileSync(appFile, source);
      for (const lane of ['prod', 'e2e'] as const) {
        const result = build(`dist-bad-${label}-${lane}`, lane === 'e2e' ? { PE_TESTIDS: 'on' } : {});
        expect(result.status, `${label} (${lane}) must fail:\n${result.output}`).not.toBe(0);
        fails(label, lane, result.output, 'UNSAFE_SPREAD');
      }
      restore();
    }

    // P1.2 — a TSX module outside every tsconfig whose `props` is shadowed: the
    // single-const read judged the parameter spread by the wrong literal.
    mkdirSync(join(consumer, 'extra'), { recursive: true });
    writeFileSync(
      join(consumer, 'extra/View.tsx'),
      [
        `const props = { title: 'ordinary' };`,
        `function Inner(props: Record<string, string>) {`,
        `  return <aside {...props}>Outside</aside>;`,
        `}`,
        `const attr = ['data', 'testid'].join(document.documentElement.dataset.separator ?? '-');`,
        `export default function View() {`,
        `  return <Inner {...Object.fromEntries([[attr, 'foreign-shadow']])} />;`,
        `}`,
        ``,
      ].join('\n'),
    );
    writeFileSync(
      appFile,
      appWith([`import View from '../extra/View';`, `const element = <View />;`]),
    );
    for (const lane of ['prod', 'e2e'] as const) {
      const result = build(`dist-bad-shadow-${lane}`, lane === 'e2e' ? { PE_TESTIDS: 'on' } : {});
      expect(result.status, `shadow (${lane}) must fail:\n${result.output}`).not.toBe(0);
      expect(namesDiagnostic(result.output, ['UNSAFE_SPREAD']), `shadow (${lane}) reports UNSAFE_SPREAD:\n${result.output}`).toBe(true);
      expect(result.output, `shadow (${lane}) names the out-of-project module`).toContain('extra/View.tsx');
    }
    restore();

    // P1.3 — an optional forwarding call the adapter never pins to the lane.
    writeFileSync(
      appFile,
      appWith([
        `import { omitTestIdAttribute } from '@playwright-elements/testids/strippable';`,
        `const attr = ['data', 'testid'].join(document.documentElement.dataset.separator ?? '-');`,
        `const props: Record<string, unknown> = { [attr]: 'optional-marker' };`,
        `const element = <main {...omitTestIdAttribute?.(props)}>Hello</main>;`,
      ]),
    );
    for (const lane of ['prod', 'e2e'] as const) {
      const result = build(`dist-bad-optional-${lane}`, lane === 'e2e' ? { PE_TESTIDS: 'on' } : {});
      expect(result.status, `optional (${lane}) must fail:\n${result.output}`).not.toBe(0);
      fails('optional', lane, result.output, 'UNSAFE_SPREAD');
    }
    restore();

    // P1.4a — the package runtime reached through a Vite alias: production only.
    writeFileSync(configFile, ALIAS_CONFIG);
    writeFileSync(
      appFile,
      appWith([`import { stampId } from '@stampRuntime';`, `const element = <span>{stampId('review.extra')}</span>;`]),
    );
    const aliasProd = build('dist-alias-prod');
    expect(aliasProd.status, `alias (prod) must fail:\n${aliasProd.output}`).not.toBe(0);
    fails('alias', 'prod', aliasProd.output, 'MACRO_RUNTIME_IMPORT');
    expect(aliasProd.output, 'the diagnostic names the alias and its target').toContain('@stampRuntime');
    expect(aliasProd.output).toMatch(/aliased to/);
    // The E2E lane keeps the runtime: the alias resolves and the codec runs.
    const aliasE2e = build('dist-alias-e2e', { PE_TESTIDS: 'on' });
    expect(aliasE2e.status, `alias (e2e) must build:\n${aliasE2e.output}`).toBe(0);
    expect(distText(consumer, 'dist-alias-e2e')).toContain('review.extra');
    restore();

    // P1.4b — a `?raw` copy of a module that declares a stamp: production only.
    writeFileSync(join(consumer, 'src/Raw.tsx'), `export const Raw = () => <b {...testIdProps('watchlist.rawSecret')}>Fixture</b>;\n`);
    writeFileSync(appFile, appWith([`import raw from './Raw.tsx?raw';`, `const element = <pre>{raw}</pre>;`]));
    const rawProd = build('dist-raw-prod');
    expect(rawProd.status, `raw (prod) must fail:\n${rawProd.output}`).not.toBe(0);
    fails('raw', 'prod', rawProd.output, 'UNANALYZED_MODULE');
    // The coordinate that means something to the author is the IMPORT, not the
    // query id: `appWith` puts `./Raw.tsx?raw` on the second line.
    expect(rawProd.output, 'the diagnostic points at the import').toMatch(/src\/App\.tsx:2:\d+/);
    // The visible label and a marker-free copy keep Vite's semantics.
    writeFileSync(join(consumer, 'src/Plain.ts'), `export const plain = 'Example testIdProps(example)';\n`);
    writeFileSync(appFile, appWith([`import plain from './Plain.ts?raw';`, `const element = <pre>{plain}</pre>;`]));
    const plainProd = build('dist-plain-prod');
    expect(plainProd.status, `a marker-free ?raw must build:\n${plainProd.output}`).toBe(0);
    const plainText = distText(consumer, 'dist-plain-prod');
    expect(plainText).toContain('Example testIdProps(example)');
    expect(plainText).not.toContain('data-testid');
    restore();

    // 7. dev: two edited files are judged on the CURRENT declaration set, and
    // the module that takes a released path answers 200 when it is asked first.
    const dev = await startDev(consumer);
    try {
      const readModule = async (path: string, needle: string): Promise<{ status: number; body: string }> => {
        const deadline = Date.now() + 20_000;
        let response = await dev.request(path);
        let body = await response.text();
        while (!body.includes(needle) && response.status === 200 && Date.now() < deadline) {
          await new Promise((ready) => setTimeout(ready, 100));
          response = await dev.request(path);
          body = await response.text();
        }
        return { status: response.status, body };
      };
      const appModule = await readModule('/src/App.tsx', 'round8.root');
      expect(appModule.status, appModule.body).toBe(200);
      expect((await readModule('/src/Helper.tsx', 'round8.helper')).status).toBe(200);

      // Both files are saved, then the TAKER of the released path is asked first.
      writeFileSync(appFile, APP_SOURCE.split('round8.root').join('round8.renamed'));
      writeFileSync(helperFile, HELPER_SOURCE.split('round8.helper').join('round8.root'));
      const taker = await readModule('/src/Helper.tsx', 'round8.root');
      expect(taker.status, taker.body).toBe(200);
      expect(taker.body).not.toContain('DUPLICATE_PATH');
      const releaser = await readModule('/src/App.tsx', 'round8.renamed');
      expect(releaser.status, releaser.body).toBe(200);
      expect(releaser.body).not.toContain('DUPLICATE_PATH');

      // The reverse: the released path goes back, the taker is asked first again.
      writeFileSync(appFile, APP_SOURCE);
      writeFileSync(helperFile, HELPER_SOURCE.split('round8.helper').join('round8.extra'));
      const takerBack = await readModule('/src/App.tsx', 'round8.root');
      expect(takerBack.status, takerBack.body).toBe(200);
      expect(takerBack.body).not.toContain('DUPLICATE_PATH');
      expect((await readModule('/src/Helper.tsx', 'round8.extra')).status).toBe(200);
    } finally {
      await dev.stop();
      restore();
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
