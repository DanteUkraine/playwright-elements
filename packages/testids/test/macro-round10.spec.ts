/**
 * Round-10 reproductions, repeated from a FRESH tarball.
 *
 * Three defects were confirmed on the release candidate, each shipping test
 * material into a production build that finished green: the position model lost
 * the spread object behind a preceding argument, a container of a container, an
 * alias bound by assignment or an optional call; the production graph audit only
 * recognised the copy of the package the PLUGIN was loaded from, so a second
 * `npm install pe-copy@file:…tgz` copy shipped its codec; and the `?raw` audit
 * skipped every module outside the Vite root, so a sibling `shared/Stamped.tsx`
 * shipped its stamp SOURCE.
 *
 * A refused build cannot render a page, so the mutation oracle is the refusal
 * plus an artifact that carries neither the attribute nor the codec, and the
 * production DOM is read on the CONTROL app, which must show the statically
 * written props and zero test attributes. The second copy and the `?raw` probes
 * are also read in the browser: the E2E lane must render `pe1.review.extra` and
 * the verbatim source, production must render neither.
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

/** Positive control: a statically named write cannot add the attribute. */
const APP_SOURCE = [
  `import Names from './Names';`,
  `import { omitTestIdAttribute } from '@playwright-elements/testids/strippable';`,
  ``,
  `const props: Record<string, string> = { title: 'initial' };`,
  `props.title = 'updated';`,
  ``,
  `export default function App() {`,
  `  return (`,
  `    <main {...omitTestIdAttribute(props)} {...testIdProps('round10.root')}>`,
  `      <h1>Round 10</h1>`,
  `      <Names />`,
  `    </main>`,
  `  );`,
  `}`,
  ``,
].join('\n');

/** A LOCAL `props` written under a composed key is a different object. */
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
  `    <section {...props} {...testIdProps('round10.names')}>`,
  `      <span data-probe="names">{label()}</span>`,
  `    </section>`,
  `  );`,
  `}`,
  ``,
].join('\n');

/** The Vite root is `app/`, so `shared/` beside it is OUTSIDE the root. */
const VITE_CONFIG = [
  `import { defineConfig } from 'vite';`,
  `import react from '@vitejs/plugin-react';`,
  `import { testIdsPlugin } from '@playwright-elements/testids/vite';`,
  ``,
  `export default defineConfig({`,
  `  root: 'app',`,
  `  plugins: [testIdsPlugin({ macro: true }), react()],`,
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
    include: ['app/src'],
  },
  null,
  2,
)}\n`;

const INDEX_HTML =
  '<!doctype html>\n<html>\n  <head><meta charset="utf-8" /><title>round10</title></head>\n  <body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body>\n</html>\n';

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

test('round 10: every reproduction holds when installed from a fresh tarball', async () => {
  test.setTimeout(1_200_000);
  const work = mkdtempSync(join(tmpdir(), 'pe-round10-'));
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

    // 2. a clean consumer holding THREE copies of the same artifact: the named
    // one, and a second physical copy installed under the alias `pe-copy`.
    const consumer = join(work, 'consumer');
    mkdirSync(consumer, { recursive: true });
    writeFileSync(join(consumer, 'package.json'), JSON.stringify({ name: 'round10-consumer', private: true, type: 'module' }));
    const install = spawnSync(
      'npm',
      ['install', '--no-audit', '--no-fund', '--loglevel=error', tarball, `pe-copy@file:${tarball}`],
      {
        cwd: consumer,
        encoding: 'utf8',
        timeout: 300_000,
        shell: process.platform === 'win32',
        windowsHide: true,
      },
    );
    expect(install.status, `npm install <tarball> failed:\n${install.stderr}${install.stdout}`).toBe(0);
    const installed = join(consumer, 'node_modules/@playwright-elements/testids');
    const copy = join(consumer, 'node_modules/pe-copy');
    // A tarball install is a real copy, not a link; both declare one name.
    for (const dir of [installed, copy]) {
      const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { name: string; version: string };
      expect(manifest.name, `${dir} keeps the published name`).toBe('@playwright-elements/testids');
      expect(manifest.version).toBe('1.1.0-rc2');
    }
    const kept = join(work, 'kept');
    mkdirSync(kept, { recursive: true });
    cpSync(installed, join(kept, 'named'), { recursive: true, dereference: true });
    cpSync(copy, join(kept, 'copy'), { recursive: true, dereference: true });
    rmSync(join(consumer, 'node_modules/@playwright-elements'), { recursive: true, force: true });
    rmSync(copy, { recursive: true, force: true });
    cpSync(join(prepareToolchain(), 'node_modules'), join(consumer, 'node_modules'), { recursive: true });
    rmSync(installed, { recursive: true, force: true });
    cpSync(join(kept, 'named'), installed, { recursive: true, dereference: true });
    cpSync(join(kept, 'copy'), copy, { recursive: true, dereference: true });

    // 3. the app the round-10 contract is observed on. `shared/` is a SIBLING of
    // the Vite root, exactly like the reviewed layout.
    mkdirSync(join(consumer, 'app/src'), { recursive: true });
    mkdirSync(join(consumer, 'shared'), { recursive: true });
    writeFileSync(join(consumer, 'tsconfig.json'), TSCONFIG);
    writeFileSync(join(consumer, 'app/index.html'), INDEX_HTML);
    writeFileSync(join(consumer, 'vite.config.ts'), VITE_CONFIG);
    writeFileSync(
      join(consumer, 'app/src/vite-env.d.ts'),
      [
        '/// <reference types="@playwright-elements/testids/macro" />',
        `declare module '*?raw' {`,
        `  const source: string;`,
        `  export default source;`,
        `}`,
        ``,
      ].join('\n'),
    );
    writeFileSync(join(consumer, 'app/src/main.tsx'), MAIN_SOURCE);
    writeFileSync(join(consumer, 'app/src/App.tsx'), APP_SOURCE);
    writeFileSync(join(consumer, 'app/src/Names.tsx'), NAMES_SOURCE);
    writeFileSync(join(consumer, 'shared/Plain.ts'), `export const plain = 'Example testIdProps(example)';\n`);
    writeFileSync(
      join(consumer, 'shared/Stamped.tsx'),
      `export const Stamped = () => <b {...testIdProps('review.sharedSecret')}>Shared</b>;\n`,
    );

    const appFile = join(consumer, 'app/src/App.tsx');
    const mainFile = join(consumer, 'app/src/main.tsx');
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
    /** Artifact text of a lane: the Vite root is `app/`, so the output is too. */
    const dist = (out: string): string => distText(consumer, join('app', out));
    const restore = (): void => {
      writeFileSync(appFile, APP_SOURCE);
      writeFileSync(mainFile, MAIN_SOURCE);
      writeFileSync(join(consumer, 'app/src/Names.tsx'), NAMES_SOURCE);
      rmSync(join(consumer, 'app/src/Extra.ts'), { force: true });
      rmSync(join(consumer, 'generated'), { recursive: true, force: true });
    };

    // 4. the project is valid TypeScript, and the CLI accepts it: the same-name
    // local object is a different binding, so `generate` and `check` stay green.
    const typed = tsc();
    expect(typed.status, `tsc failed:\n${typed.stdout}${typed.stderr}`).toBe(0);
    const generated = cli('generate', '--macro', '--out', 'generated/registry.ts');
    expect(generated.status, `generate --macro failed:\n${generated.stdout}${generated.stderr}`).toBe(0);
    expect(readFileSync(join(consumer, 'generated/registry.ts'), 'utf8')).toContain('root: stampId("round10.root")');
    const checked = cli('check', '--macro', '--out', 'generated/registry.ts');
    expect(checked.status, `check --macro failed:\n${checked.stdout}${checked.stderr}`).toBe(0);

    // 5. both lanes build, and the artifact decides what shipped.
    const prod = build('dist-prod');
    expect(prod.status, `production build failed:\n${prod.output}`).toBe(0);
    const e2e = build('dist-e2e', { PE_TESTIDS: 'on' });
    expect(e2e.status, `E2E build failed:\n${e2e.output}`).toBe(0);
    const prodText = dist('dist-prod');
    for (const token of ['data-testid', 'pe1.', 'stampProps', 'round10.']) {
      expect(prodText.includes(token), `production artifact contains ${token}`).toBe(false);
    }
    const e2eText = dist('dist-e2e');
    for (const token of ['pe1.', 'stampProps', 'round10.root', 'round10.names']) {
      expect(e2eText, `E2E artifact carries ${token}`).toContain(token);
    }

    // 6. the browser sees the same component with the same text in both lanes.
    const readLane = async (
      browser: Browser,
      dir: string,
    ): Promise<{ stamped: number; values: string[]; probes: Record<string, string>; title: string | null; errors: string[] }> => {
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
          Object.fromEntries(
            [...document.querySelectorAll('[data-probe]')].map((element) => [
              element.getAttribute('data-probe') ?? '',
              element.textContent ?? '',
            ]),
          ),
        );
        const title = await page.evaluate(() => document.querySelector('main')?.getAttribute('title') ?? null);
        return { stamped, values, probes, title, errors };
      } finally {
        await page.close();
        server.close();
      }
    };
    const browser: Browser = await chromium.launch();
    try {
      const production = await readLane(browser, join('app', 'dist-prod'));
      expect(production.errors, 'production page errors').toEqual([]);
      // The actual production DOM: no attribute, and the statically named write
      // that reached it is the ORDINARY one.
      expect(production.stamped, 'production DOM carries no test attribute').toBe(0);
      expect(production.values).toEqual([]);
      expect(production.title).toBe('updated');
      expect(production.probes.names).toBe('same-name');

      const e2eLane = await readLane(browser, join('app', 'dist-e2e'));
      expect(e2eLane.errors, 'E2E page errors').toEqual([]);
      expect(e2eLane.probes, 'the two lanes render the same text').toEqual(production.probes);
      expect(e2eLane.title).toBe('updated');
      expect(e2eLane.values.sort()).toEqual(['pe1.round10.names', 'pe1.round10.root']);

      // 7. every route the object took into a call: both lanes refuse it, with
      // the coordinates, and no artifact carrying the attribute or the codec is
      // left behind (a refused build renders no DOM at all).
      const fails = (label: string, lane: 'prod' | 'e2e', output: string, code: string): void => {
        expect(output, `${label} (${lane}) must report ${code}:\n${output}`).toContain(code);
        expect(namesDiagnostic(output, [code]), `${label} (${lane}) needs file:line:col:\n${output}`).toBe(true);
        expect(output, `${label} (${lane}) points at the module that must change`).toContain('app/src/');
      };
      const mutations: [string, string][] = [
        [
          'prefixed-tuple',
          appWith([
            `const key = ${RUNTIME_KEY};`,
            `function decorate(_flag: boolean, obj: Record<string, string>, name: string) { obj[name] = 'prefixed-tuple'; }`,
            `const props: Record<string, string> = { title: 'safe' };`,
            `const args = [props, key] as const;`,
            `decorate(false, ...args);`,
            `const element = <main {...props} {...testIdProps('round10.tuple')}>Hello</main>;`,
          ]),
        ],
        [
          'nested-container',
          appWith([
            `const key = ${RUNTIME_KEY};`,
            `const props: Record<string, string> = { title: 'safe' };`,
            `const holder = { inner: { props } };`,
            `holder.inner.props[key] = 'nested-container';`,
            `const element = <main {...props} {...testIdProps('round10.container')}>Hello</main>;`,
          ]),
        ],
        [
          'assigned-alias',
          appWith([
            `const key = ${RUNTIME_KEY};`,
            `const props: Record<string, string> = { title: 'safe' };`,
            `let alias: typeof props;`,
            `alias = props;`,
            `alias[key] = 'assigned-alias';`,
            `const element = <main {...props} {...testIdProps('round10.alias')}>Hello</main>;`,
          ]),
        ],
        [
          'optional-call',
          appWith([
            `const key = ${RUNTIME_KEY};`,
            `function decorate(obj: Record<string, string>, name: string) { obj[name] = 'optional-mutation'; }`,
            `const props: Record<string, string> = { title: 'safe' };`,
            `decorate?.(props, key);`,
            `const element = <main {...props} {...testIdProps('round10.optional')}>Hello</main>;`,
          ]),
        ],
      ];
      for (const [label, source] of mutations) {
        writeFileSync(appFile, source);
        const mutantTyped = tsc();
        expect(mutantTyped.status, `${label} must still be valid TypeScript:\n${mutantTyped.stdout}${mutantTyped.stderr}`).toBe(0);
        for (const lane of ['prod', 'e2e'] as const) {
          const out = `dist-bad-${label}-${lane}`;
          const result = build(out, lane === 'e2e' ? { PE_TESTIDS: 'on' } : {});
          expect(result.status, `${label} (${lane}) must fail:\n${result.output}`).not.toBe(0);
          fails(label, lane, result.output, 'UNSAFE_SPREAD');
          const text = dist(out);
          expect(text.includes('data-testid') || text.includes('pe1.'), `${label} (${lane}) left an artifact`).toBe(false);
        }
        restore();
      }

      // 8. the SAME artifact installed twice: `pe-copy/stamp` is the package
      // runtime in a physically different directory that declares the same name.
      writeFileSync(join(consumer, 'app/src/Extra.ts'), `export { stampId } from 'pe-copy/stamp';\n`);
      writeFileSync(
        appFile,
        appWith([
          `import { stampId } from './Extra';`,
          `const element = <span data-probe="copy">{stampId('review.extra')}</span>;`,
        ]),
      );
      const copyTyped = tsc();
      expect(copyTyped.status, `tsc (second copy) failed:\n${copyTyped.stdout}${copyTyped.stderr}`).toBe(0);
      const copyProd = build('dist-copy-prod');
      expect(copyProd.status, `second copy (prod) must fail:\n${copyProd.output}`).not.toBe(0);
      fails('second-copy', 'prod', copyProd.output, 'MACRO_RUNTIME_IMPORT');
      expect(copyProd.output, 'the diagnostic names the copy that shipped').toContain('node_modules/pe-copy/');
      expect(copyProd.output, 'the diagnostic names the import site').toContain('app/src/Extra.ts');
      const copyArtifact = dist('dist-copy-prod');
      expect(copyArtifact.includes('review.extra'), 'the refused build shipped the ID').toBe(false);
      expect(copyArtifact.includes('pe1.'), 'the refused build shipped the codec').toBe(false);
      // The E2E lane keeps the runtime, and the browser renders the same ID.
      const copyE2e = build('dist-copy-e2e', { PE_TESTIDS: 'on' });
      expect(copyE2e.status, `second copy (e2e) must build:\n${copyE2e.output}`).toBe(0);
      expect(dist('dist-copy-e2e')).toContain('review.extra');
      const copyPage = await readLane(browser, join('app', 'dist-copy-e2e'));
      expect(copyPage.errors, 'second-copy page errors').toEqual([]);
      expect(copyPage.probes.copy, 'the copied package computes the same stamp').toBe('pe1.review.extra');
      restore();

      // 9. a `?raw` copy of a module OUTSIDE the Vite root: Vite reads the
      // sibling file and ships its text, so the audit must refuse it.
      writeFileSync(
        appFile,
        appWith([
          `import raw from '../../shared/Stamped.tsx?raw';`,
          `const element = <pre data-probe="raw">{raw}</pre>;`,
        ]),
      );
      const rawTyped = tsc();
      expect(rawTyped.status, `tsc (?raw outside the root) failed:\n${rawTyped.stdout}${rawTyped.stderr}`).toBe(0);
      const rawProd = build('dist-raw-prod');
      expect(rawProd.status, `?raw outside the root (prod) must fail:\n${rawProd.output}`).not.toBe(0);
      fails('raw-outside-root', 'prod', rawProd.output, 'UNANALYZED_MODULE');
      expect(rawProd.output, 'the diagnostic names the shared file').toContain('shared/Stamped.tsx?raw');
      expect(rawProd.output, 'the diagnostic names the import').toContain('app/src/App.tsx');
      const rawArtifact = dist('dist-raw-prod');
      expect(rawArtifact.includes('review.sharedSecret'), 'the refused build shipped the stamp source').toBe(false);
      expect(rawArtifact.includes('testIdProps'), 'the refused build shipped the macro call').toBe(false);
      // The E2E lane ships the verbatim text, and the browser shows it.
      const rawE2e = build('dist-raw-e2e', { PE_TESTIDS: 'on' });
      expect(rawE2e.status, `?raw outside the root (e2e) must build:\n${rawE2e.output}`).toBe(0);
      const rawPage = await readLane(browser, join('app', 'dist-raw-e2e'));
      expect(rawPage.errors, '?raw page errors').toEqual([]);
      expect(rawPage.probes.raw, 'the E2E lane renders the source it was given').toContain('review.sharedSecret');
      expect(rawPage.probes.raw, 'and the call itself, as text').toContain('testIdProps');

      // 10. the control: a marker-free sibling module keeps `?raw` semantics in
      // BOTH lanes, and the label that spells the macro name is only text.
      writeFileSync(
        appFile,
        appWith([
          `import plain from '../../shared/Plain.ts?raw';`,
          `const element = <pre data-probe="plain">{plain}</pre>;`,
        ]),
      );
      const plainProd = build('dist-plain-prod');
      expect(plainProd.status, `marker-free ?raw (prod) must build:\n${plainProd.output}`).toBe(0);
      const plainArtifact = dist('dist-plain-prod');
      expect(plainArtifact, 'the plain copy still ships').toContain('Example testIdProps(example)');
      expect(plainArtifact.includes('data-testid'), 'the plain copy stays data').toBe(false);
      const plainPage = await readLane(browser, join('app', 'dist-plain-prod'));
      expect(plainPage.errors, 'plain ?raw page errors').toEqual([]);
      expect(plainPage.probes.plain, 'the production DOM shows the text').toContain('Example testIdProps(example)');
      expect(plainPage.stamped, 'and no attribute').toBe(0);
      restore();
    } finally {
      await browser.close();
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
