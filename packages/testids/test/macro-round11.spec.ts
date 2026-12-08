/**
 * Round-11 reproductions, repeated from a FRESH tarball.
 *
 * Three defects were confirmed on the release candidate, each letting a
 * production build finish green over test material: a container that stores
 * itself (`holder.self = holder`) made the reference model recurse until the
 * stack ran out, so `generate`, `check` and BOTH builds died with a
 * `RangeError`; the same model lost the spread object behind the second branch
 * of a conditional container, a member named at runtime and a member ASSIGNED
 * into a nested container; and the raw audit skipped installed dependencies
 * (`pkg/Fixture.tsx?raw`) and `public/`, both of which Vite copies verbatim.
 *
 * A refused build renders no page, so the mutation oracle is the refusal plus
 * an artifact that carries neither the attribute nor the stamp source, and the
 * production DOM is read on the CONTROL app: the cycle is accepted there, the
 * statically written props still render, and no test attribute exists. The
 * `?raw` and `public/` probes are read in the browser as well: the E2E lane
 * must render what production refuses.
 */

import { test, expect, chromium, type Browser } from '@playwright/test';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildLane, distText } from './strict-lanes';
import { prepareToolchain } from './toolchain';

const PKG_ROOT = join(__dirname, '..');

/** The attribute composed at render time: no literal for an artifact scan. */
const RUNTIME_KEY = `['data', 'testid'].join(document.documentElement.dataset.separator ?? '-')`;

/**
 * The control app: a container that stores ITSELF never writes the object, a
 * statically named write does, and the object is read through the container.
 * Before the fix the cycle alone failed `generate`, `check` and both builds.
 */
const APP_SOURCE = [
  `import Names from './Names';`,
  `import { omitTestIdAttribute } from '@playwright-elements/testids/strippable';`,
  ``,
  `const props: Record<string, string> = { title: 'initial' };`,
  `props.title = 'updated';`,
  `const holder: { props: Record<string, string>; self?: unknown } = { props };`,
  `holder.self = holder;`,
  ``,
  `export default function App() {`,
  `  return (`,
  `    <main {...omitTestIdAttribute(props)} {...testIdProps('round11.root')}>`,
  `      <h1>Round 11</h1>`,
  `      <span data-probe="cycled">{holder.props.title}</span>`,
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
  `    <section {...props} {...testIdProps('round11.names')}>`,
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
  '<!doctype html>\n<html>\n  <head><meta charset="utf-8" /><title>round11</title></head>\n  <body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body>\n</html>\n';

const MAIN_SOURCE = [
  `import { createRoot } from 'react-dom/client';`,
  `import App from './App';`,
  ``,
  `createRoot(document.getElementById('root')!).render(<App />);`,
  ``,
].join('\n');

const ENV_DTS = [
  '/// <reference types="@playwright-elements/testids/macro" />',
  `declare module '*?raw' {`,
  `  const source: string;`,
  `  export default source;`,
  `}`,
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

test('round 11: every reproduction holds when installed from a fresh tarball', async () => {
  test.setTimeout(1_200_000);
  const work = mkdtempSync(join(tmpdir(), 'pe-round11-'));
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

    // 2. a real dependency package, packed and installed like any other: its
    //    TSX is what a `?raw` import of `@demo/shared-widget/Fixture.tsx`
    //    copies into the bundle.
    const widget = join(work, 'widget');
    mkdirSync(widget, { recursive: true });
    writeFileSync(
      join(widget, 'package.json'),
      JSON.stringify(
        {
          name: '@demo/shared-widget',
          version: '1.0.0',
          files: ['Fixture.tsx', 'Plain.ts'],
          exports: { './Fixture.tsx': './Fixture.tsx', './Plain.ts': './Plain.ts' },
        },
        null,
        2,
      ),
    );
    writeFileSync(
      join(widget, 'Fixture.tsx'),
      `export const Fixture = () => <aside {...testIdProps('review.packageSecret')}>Shared</aside>;\n`,
    );
    writeFileSync(join(widget, 'Plain.ts'), `export const plain = 'Example testIdProps(example)';\n`);
    const widgetPack = spawnSync('npm', ['pack', '--pack-destination', packs], {
      cwd: widget,
      encoding: 'utf8',
      timeout: 120_000,
      shell: process.platform === 'win32',
      windowsHide: true,
    });
    expect(widgetPack.status, `npm pack (widget) failed:\n${widgetPack.stderr}${widgetPack.stdout}`).toBe(0);
    const widgetTarball = join(
      packs,
      readdirSync(packs).find((file) => file.startsWith('demo-shared-widget') && file.endsWith('.tgz'))!,
    );

    // 3. a clean consumer holding the released artifact and the dependency.
    const consumer = join(work, 'consumer');
    mkdirSync(consumer, { recursive: true });
    writeFileSync(join(consumer, 'package.json'), JSON.stringify({ name: 'round11-consumer', private: true, type: 'module' }));
    const install = spawnSync(
      'npm',
      ['install', '--no-audit', '--no-fund', '--loglevel=error', tarball, widgetTarball],
      {
        cwd: consumer,
        encoding: 'utf8',
        timeout: 300_000,
        shell: process.platform === 'win32',
        windowsHide: true,
      },
    );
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
    expect(existsSync(join(consumer, 'node_modules/@demo/shared-widget/Fixture.tsx')), 'the dependency is a real package').toBe(true);

    // 4. the app the round-11 contract is observed on.
    mkdirSync(join(consumer, 'src'), { recursive: true });
    writeFileSync(join(consumer, 'tsconfig.json'), TSCONFIG);
    writeFileSync(join(consumer, 'index.html'), INDEX_HTML);
    writeFileSync(join(consumer, 'vite.config.ts'), VITE_CONFIG);
    writeFileSync(join(consumer, 'src/vite-env.d.ts'), ENV_DTS);
    writeFileSync(join(consumer, 'src/main.tsx'), MAIN_SOURCE);
    writeFileSync(join(consumer, 'src/App.tsx'), APP_SOURCE);
    writeFileSync(join(consumer, 'src/Names.tsx'), NAMES_SOURCE);

    const appFile = join(consumer, 'src/App.tsx');
    const mainFile = join(consumer, 'src/main.tsx');
    const tsconfigFile = join(consumer, 'tsconfig.json');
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
    const build = (out: string, env: { PE_TESTIDS?: string } = {}) => buildLane(consumer, out, env);
    const dist = (out: string): string => distText(consumer, out);
    const restore = (): void => {
      writeFileSync(appFile, APP_SOURCE);
      writeFileSync(mainFile, MAIN_SOURCE);
      rmSync(join(consumer, 'public'), { recursive: true, force: true });
      rmSync(join(consumer, 'generated'), { recursive: true, force: true });
    };

    // 5. the cycle is valid TypeScript and the CLI finishes the analysis: the
    //    container that stores itself is not a reason to fail a build.
    const typed = tsc();
    expect(typed.status, `tsc failed:\n${typed.stdout}${typed.stderr}`).toBe(0);
    const generated = cli('generate', '--macro', '--out', 'generated/registry.ts');
    expect(generated.status, `generate --macro failed (a cycle must not crash):\n${generated.stdout}${generated.stderr}`).toBe(0);
    expect(generated.stderr).not.toContain('Maximum call stack');
    expect(readFileSync(join(consumer, 'generated/registry.ts'), 'utf8')).toContain('root: stampId("round11.root")');
    const checked = cli('check', '--macro', '--out', 'generated/registry.ts');
    expect(checked.status, `check --macro failed:\n${checked.stdout}${checked.stderr}`).toBe(0);

    // 6. both lanes build on the control app, and the artifact decides what shipped.
    const prod = build('dist-prod');
    expect(prod.status, `production build failed:\n${prod.output}`).toBe(0);
    expect(prod.output).not.toContain('Maximum call stack');
    const e2e = build('dist-e2e', { PE_TESTIDS: 'on' });
    expect(e2e.status, `E2E build failed:\n${e2e.output}`).toBe(0);
    const prodText = dist('dist-prod');
    for (const token of ['data-testid', 'pe1.', 'stampProps', 'round11.']) {
      expect(prodText.includes(token), `production artifact contains ${token}`).toBe(false);
    }
    const e2eText = dist('dist-e2e');
    for (const token of ['pe1.', 'stampProps', 'round11.root', 'round11.names']) {
      expect(e2eText, `E2E artifact carries ${token}`).toContain(token);
    }

    // 7. the browser sees the same component with the same text in both lanes.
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
      const production = await readLane(browser, 'dist-prod');
      expect(production.errors, 'production page errors').toEqual([]);
      // The actual production DOM: no attribute, and the statically named write
      // that reached it is the ORDINARY one.
      expect(production.stamped, 'production DOM carries no test attribute').toBe(0);
      expect(production.values).toEqual([]);
      expect(production.title).toBe('updated');
      expect(production.probes.cycled, 'the cycle reads the object it stores').toBe('updated');
      expect(production.probes.names).toBe('same-name');

      const e2eLane = await readLane(browser, 'dist-e2e');
      expect(e2eLane.errors, 'E2E page errors').toEqual([]);
      expect(e2eLane.probes, 'the two lanes render the same text').toEqual(production.probes);
      expect(e2eLane.title).toBe('updated');
      expect(e2eLane.values.sort()).toEqual(['pe1.round11.names', 'pe1.round11.root']);

      // 8. every route the object takes into a write: both lanes refuse it, with
      // the coordinates, and no artifact carrying the attribute is left behind.
      const fails = (label: string, lane: 'prod' | 'e2e', output: string): void => {
        expect(output, `${label} (${lane}) must report UNSAFE_SPREAD:\n${output}`).toContain('UNSAFE_SPREAD');
        expect(output, `${label} (${lane}) needs file:line:col:\n${output}`).toMatch(/src\/App\.tsx:\d+:\d+/);
      };
      const mutations: [string, string][] = [
        [
          'cyclic-write',
          appWith([
            `const key = ${RUNTIME_KEY};`,
            `const props: Record<string, string> = { title: 'safe' };`,
            `const holder: { props: Record<string, string>; self?: unknown } = { props };`,
            `holder.self = holder;`,
            `(holder.self as typeof holder).props[key] = 'cyclic-write';`,
            `const element = <main {...props} {...testIdProps('round11.cyclic')}>Hello</main>;`,
          ]),
        ],
        [
          'second-branch',
          appWith([
            `const key = ${RUNTIME_KEY};`,
            `const props: Record<string, string> = { title: 'safe' };`,
            `const left = document.documentElement.dataset.variant === 'left';`,
            `const holder = left ? { first: props } : { second: props };`,
            `if (holder.second) holder.second[key] = 'second-branch';`,
            `const element = <main {...props} {...testIdProps('round11.branch')}>Hello</main>;`,
          ]),
        ],
        [
          'computed-container',
          appWith([
            `const key = ${RUNTIME_KEY};`,
            `const props: Record<string, string> = { title: 'safe' };`,
            `const slot = document.documentElement.dataset.slot ?? 'wrapped';`,
            `const holder: Record<string, Record<string, string>> = { [slot]: props };`,
            `holder[slot][key] = 'computed-container';`,
            `const element = <main {...props} {...testIdProps('round11.computed')}>Hello</main>;`,
          ]),
        ],
        [
          'nested-write',
          appWith([
            `const key = ${RUNTIME_KEY};`,
            `const props: Record<string, string> = { title: 'safe' };`,
            `const holder = { inner: { props: {} as Record<string, string> } };`,
            `holder.inner.props = props;`,
            `holder.inner.props[key] = 'nested-write';`,
            `const element = <main {...props} {...testIdProps('round11.nested')}>Hello</main>;`,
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
          fails(label, lane, result.output);
          const text = dist(out);
          expect(text.includes('data-testid') || text.includes('pe1.'), `${label} (${lane}) left an artifact`).toBe(false);
        }
        // The CLI refuses the same shape at the same coordinates.
        const mutateCheck = cli('check', '--macro', '--out', 'generated/registry.ts');
        // 2 is the analysis verdict (1 is registry drift), and the diagnostic
        // names the write, not the file it happened to be in.
        expect(mutateCheck.status, `${label}: check --macro must refuse:\n${mutateCheck.stdout}${mutateCheck.stderr}`).toBe(2);
        expect(mutateCheck.stdout + mutateCheck.stderr).toContain('UNSAFE_SPREAD');
        expect(mutateCheck.stdout + mutateCheck.stderr).toMatch(/App\.tsx:\d+:\d+/);
        restore();
      }

      // 9. a `?raw` copy of an INSTALLED dependency's file: the bundle carries
      // that package's source, stamp call included.
      writeFileSync(
        appFile,
        appWith([
          `import raw from '@demo/shared-widget/Fixture.tsx?raw';`,
          `const element = <pre data-probe="packageRaw">{raw}</pre>;`,
        ]),
      );
      const rawTyped = tsc();
      expect(rawTyped.status, `tsc (dependency ?raw) failed:\n${rawTyped.stdout}${rawTyped.stderr}`).toBe(0);
      const rawProd = build('dist-raw-prod');
      expect(rawProd.status, `dependency ?raw (prod) must fail:\n${rawProd.output}`).not.toBe(0);
      expect(rawProd.output, 'the diagnostic names the dependency file').toContain(
        'node_modules/@demo/shared-widget/Fixture.tsx?raw',
      );
      expect(rawProd.output, 'the diagnostic names the import').toContain('src/App.tsx:1');
      const rawArtifact = dist('dist-raw-prod');
      expect(rawArtifact.includes('review.packageSecret'), 'the refused build shipped the stamp source').toBe(false);
      expect(rawArtifact.includes('testIdProps'), 'the refused build shipped the macro call').toBe(false);
      // The E2E lane keeps `?raw` semantics, and the browser shows the source.
      const rawE2e = build('dist-raw-e2e', { PE_TESTIDS: 'on' });
      expect(rawE2e.status, `dependency ?raw (e2e) must build:\n${rawE2e.output}`).toBe(0);
      const rawPage = await readLane(browser, 'dist-raw-e2e');
      expect(rawPage.errors, 'dependency ?raw page errors').toEqual([]);
      expect(rawPage.probes.packageRaw, 'the E2E lane renders the source it was given').toContain('review.packageSecret');
      expect(rawPage.probes.packageRaw, 'and the call itself, as text').toContain('testIdProps');

      // 10. the control: the SAME package, a file with no test-ID markers.
      writeFileSync(
        appFile,
        appWith([`import plain from '@demo/shared-widget/Plain.ts?raw';`, `const element = <pre data-probe="plain">{plain}</pre>;`]),
      );
      const plainProd = build('dist-plain-prod');
      expect(plainProd.status, `marker-free dependency ?raw (prod) must build:\n${plainProd.output}`).toBe(0);
      expect(dist('dist-plain-prod'), 'the plain copy still ships').toContain('Example testIdProps(example)');
      const plainPage = await readLane(browser, 'dist-plain-prod');
      expect(plainPage.errors, 'plain ?raw page errors').toEqual([]);
      expect(plainPage.probes.plain, 'the production DOM shows the text').toContain('Example testIdProps(example)');
      expect(plainPage.stamped, 'and no attribute').toBe(0);
      restore();

      // 11. a stamped source file in `public/`: Vite copies the directory into
      // the output verbatim, so the file would ship next to the bundle.
      mkdirSync(join(consumer, 'public'), { recursive: true });
      writeFileSync(
        join(consumer, 'public/fixture.tsx'),
        `export const Fixture = () => <b {...testIdProps('review.publicSecret')}>Public</b>;\n`,
      );
      const publicProd = build('dist-public-prod');
      expect(publicProd.status, `public/ stamp (prod) must fail:\n${publicProd.output}`).not.toBe(0);
      expect(publicProd.output, 'the diagnostic names the copied file').toContain('public/fixture.tsx UNANALYZED_MODULE');
      expect(existsSync(join(consumer, 'dist-public-prod/fixture.tsx')), 'the refused build copied nothing').toBe(false);
      expect(dist('dist-public-prod').includes('review.publicSecret'), 'the stamp source shipped').toBe(false);

      // 12. the control: a public file without test-ID markers is static data.
      writeFileSync(join(consumer, 'public/fixture.tsx'), `export const value = 1;\n`);
      const publicPlain = build('dist-public-plain');
      expect(publicPlain.status, `marker-free public file (prod) must build:\n${publicPlain.output}`).toBe(0);
      expect(existsSync(join(consumer, 'dist-public-plain/fixture.tsx')), 'Vite copied the ordinary public file').toBe(true);
      restore();
    } finally {
      await browser.close();
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
