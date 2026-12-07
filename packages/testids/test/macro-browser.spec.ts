/**
 * End-to-end proof of macro mode on the self-contained `macro-app` fixture:
 *
 *   components use `{...testIdProps("path", key?)}` with NO test-ID imports;
 *   `generate-registry --macro` builds the typed registry from the TSX stamps;
 *   tsc accepts the app + registry (and every @ts-expect-error negative errors);
 *   the REAL build entry point (the fixture's vite.config.ts) is built twice —
 *   production (stamp stripped) and E2E (PE_TESTIDS=on, attribute injected) —
 *   and both lanes are driven in Chromium through roles and visible text.
 *
 * Assertions: identical interaction results in both lanes (incl. the ordinary
 * component state), expected ID values in E2E matching the registry byte for
 * byte, selectors locating elements, no duplicates in E2E, ZERO data-testid in
 * production, clean production artifacts (incl. sanitized sourcemaps), and a
 * negative browser probe whose repeated key fails naming the duplicate.
 * A plugin-less build is also shown to leave `testIdProps` undefined at
 * runtime — tsc alone does not install the plugin, hence the entry-point check.
 */

import { test, expect, chromium, type Browser, type Page } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BIN } from './cli-fixture';
import { buildLane, distText } from './strict-lanes';
import { prepareFixture, type FixtureApp } from './toolchain';
import { stampId, stampExactSelector, stampFamilySelector, encodeStampValue } from '../src/stamp';

interface Served {
  readonly server: Server;
  readonly port: number;
  close(): void;
}

const serve = async (root: string): Promise<Served> => {
  const server = createServer((req, res) => {
    const rel = req.url === '/' ? 'index.html' : (req.url ?? '').split('?')[0].replace(/^\//, '');
    const full = join(root, rel);
    if (!existsSync(full)) {
      res.statusCode = 404;
      res.end();
      return;
    }
    res.setHeader(
      'content-type',
      full.endsWith('.js') ? 'text/javascript' : full.endsWith('.map') ? 'application/json' : full.endsWith('.html') ? 'text/html' : 'text/plain',
    );
    res.end(readFileSync(full));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  return { server, port, close: () => server.close() };
};

interface ScenarioResult {
  readonly errors: string[];
  readonly heading: number;
  readonly counterText: string | null;
  readonly stamped: number;
  readonly rootAttr: string | null;
  readonly rowAttrs: string[];
  /** The forwarding component's element: the helper must decide its attributes. */
  readonly cardAttr: string | null;
  /** A visible label that spells a stamp call; it is text, not a call. */
  readonly exampleText: string | null;
}

/** The one non-empty scenario: drive the button by role+name, read state by visible text. */
const runScenario = async (page: Page): Promise<ScenarioResult> => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.waitForFunction(() => (document.getElementById('root')?.childElementCount ?? 0) > 0, undefined, { timeout: 15_000 });
  await page.getByRole('button', { name: 'Increment' }).click();
  await page.getByRole('button', { name: 'Increment' }).click();
  await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
  const counterText = await page.locator('span', { hasText: '2' }).first().textContent().catch(() => null);
  const heading = await page.getByRole('heading', { name: 'Watchlist' }).count();
  const stamped = await page.evaluate(() => document.querySelectorAll('[data-testid]').length);
  const rootAttr = await page.evaluate(() => document.querySelector('section')?.getAttribute('data-testid') ?? null);
  const rowAttrs = await page.evaluate(() => [...document.querySelectorAll('li')].map((li) => li.getAttribute('data-testid') ?? ''));
  const cardAttr = await page.evaluate(() => document.querySelector('article')?.getAttribute('data-testid') ?? null);
  const exampleText = await page.evaluate(() => document.querySelector('article + p')?.textContent ?? null);
  return { errors, heading, counterText, stamped, rootAttr, rowAttrs, cardAttr, exampleText };
};

test.describe('macro-app fixture: generate, tsc, two real builds, two browsers', () => {
  test.setTimeout(420_000);
  let app: FixtureApp;
  let browser: Browser;
  interface RegistryShape {
    readonly ids: {
      readonly watchlist: {
        readonly root: string;
        readonly list: (key: string) => string;
        readonly row: (key: string) => string;
      };
    };
    readonly selectors: {
      readonly watchlist: {
        readonly root: string;
        readonly row: { readonly exact: (key: string) => string; readonly family: () => string };
      };
    };
  }
  let registry: RegistryShape;

  test.beforeAll(async () => {
    app = prepareFixture('macro-app');
    browser = await chromium.launch();
    // 1. the CLI generates the typed registry from the TSX stamps (tsconfig-driven scan)
    const gen = spawnSync(process.execPath, [BIN, 'generate', '--macro'], { cwd: app.dir, encoding: 'utf8', timeout: 60_000 });
    expect(gen.status, `generate failed:\n${gen.stderr}${gen.stdout}`).toBe(0);
    expect(existsSync(join(app.dir, 'src/testIds/registry.generated.ts'))).toBe(true);
    // 2. tsc accepts the whole app + the generated registry; every @ts-expect-error in
    //    registry.types.spec.ts must really error (otherwise tsc reports the unused directive)
    const tsc = spawnSync(process.execPath, [join(app.dir, 'node_modules/typescript/bin/tsc'), '--noEmit', '-p', 'tsconfig.json'], {
      cwd: app.dir,
      encoding: 'utf8',
      timeout: 120_000,
    });
    expect(tsc.status, `tsc failed:\n${tsc.stdout}${tsc.stderr}`).toBe(0);
    // negative control: an unguarded wrong assignment MUST fail tsc
    writeFileSync(
      join(app.dir, 'src/negative-control.ts'),
      `import { ids } from './testIds/registry.generated';\nimport type { TestId } from '@playwright-elements/testids/builder';\nconst bad: TestId<'watchlist.row'> = 'not-an-id';\nexport default bad;\n`,
    );
    const tscNeg = spawnSync(process.execPath, [join(app.dir, 'node_modules/typescript/bin/tsc'), '--noEmit', '-p', 'tsconfig.json'], {
      cwd: app.dir,
      encoding: 'utf8',
      timeout: 120_000,
    });
    expect(tscNeg.status).not.toBe(0);
    expect(tscNeg.stdout + tscNeg.stderr).toContain('negative-control.ts');
    // 3. build BOTH lanes through the real build entry point (vite.config.ts)
    const prod = buildLane(app.dir, 'dist-prod', {});
    expect(prod.status, `prod build failed:\n${prod.output}`).toBe(0);
    const e2e = buildLane(app.dir, 'dist-e2e', { PE_TESTIDS: 'on' });
    expect(e2e.status, `e2e build failed:\n${e2e.output}`).toBe(0);
    // the generated registry is importable and typed
    registry = (await import(join(app.dir, 'src/testIds/registry.generated.ts'))) as unknown as RegistryShape;
  });

  test.afterAll(async () => {
    await browser?.close();
    app?.cleanup();
  });

  test('the generated registry matches the shared codec byte for byte', () => {
    expect(registry.ids.watchlist.root).toBe(stampId('watchlist.root'));
    expect(registry.ids.watchlist.root).toBe('pe1.watchlist.root');
    expect(registry.ids.watchlist.row('tech/AAPL')).toBe(encodeStampValue('watchlist.row', 'tech/AAPL'));
    expect(registry.ids.watchlist.list('meme')).toBe('pe1.watchlist.list@4:meme');
    expect(registry.selectors.watchlist.root).toBe('[data-testid="pe1.watchlist.root"]');
    expect(registry.selectors.watchlist.row.exact('tech/AAPL')).toBe(stampExactSelector('watchlist.row', 'tech/AAPL'));
    expect(registry.selectors.watchlist.row.family()).toBe(stampFamilySelector('watchlist.row'));
  });

  test('both lanes run the same scenario with identical results; E2E has the IDs, prod has none', async () => {
    const results: Record<string, ScenarioResult> = {};
    for (const lane of ['dist-prod', 'dist-e2e']) {
      const served = await serve(join(app.dir, lane));
      const page = await browser.newPage();
      await page.goto(`http://127.0.0.1:${served.port}/`);
      results[lane] = await runScenario(page);
      await page.close();
      served.close();
    }
    const prod = results['dist-prod'];
    const e2e = results['dist-e2e'];
    // the same non-empty scenario through roles + visible text, same outcome
    for (const r of [prod, e2e]) {
      expect(r.errors).toEqual([]);
      expect(r.heading).toBe(1);
      expect(r.counterText).toBe('2'); // ordinary component state moved identically
    }
    // production: zero test attributes in the DOM
    expect(prod.stamped).toBe(0);
    expect(prod.rootAttr).toBeNull();
    expect(prod.rowAttrs.every((a) => a === '')).toBe(true);
    // The forwarding helper stripped the runtime-built attribute, and the visible
    // label that merely spells a stamp call rendered as text.
    expect(prod.cardAttr).toBeNull();
    expect(prod.exampleText).toBe('Example testIdProps(example)');
    // E2E: the expected values, matching the registry
    expect(e2e.stamped).toBe(13);
    // E2E keeps the forwarded attribute the helper stripped in production.
    expect(e2e.cardAttr).toBe('legacy-forwarded');
    expect(e2e.exampleText).toBe('Example testIdProps(example)');
    expect(e2e.rootAttr).toBe(registry.ids.watchlist.root);
    expect(e2e.rowAttrs.sort()).toEqual(
      [registry.ids.watchlist.row('tech/AAPL'), registry.ids.watchlist.row('tech/MSFT'), registry.ids.watchlist.row('meme/AAPL')].sort(),
    );
  });

  test('E2E: selectors from the registry locate the elements; values match the browser', async () => {
    const served = await serve(join(app.dir, 'dist-e2e'));
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${served.port}/`);
    await page.waitForFunction(() => (document.getElementById('root')?.childElementCount ?? 0) > 0, undefined, { timeout: 15_000 });
    expect(await page.locator(registry.selectors.watchlist.root as string).count()).toBe(1);
    const row = page.locator(registry.selectors.watchlist.row.exact('tech/AAPL') as string);
    expect(await row.count()).toBe(1);
    expect((await row.first().textContent())?.trim()).toBe('AAPL');
    expect(await page.locator(registry.selectors.watchlist.row.family() as string).count()).toBe(3);
    // the attribute in the DOM is byte-identical to the factory value
    const attr = await page.evaluate(
      (sel) => document.querySelector(sel)?.getAttribute('data-testid') ?? null,
      registry.selectors.watchlist.row.exact('tech/AAPL') as string,
    );
    expect(attr).toBe(registry.ids.watchlist.row('tech/AAPL'));
    // a key with special characters: factory, selector and browser agree
    const special = 'a@b:1 "q" \\ юникод 😀';
    await page.evaluate(
      ([value]) => {
        const el = document.createElement('li');
        el.setAttribute('data-testid', value);
        el.id = 'special-probe';
        document.getElementById('root')!.appendChild(el);
      },
      [encodeStampValue('watchlist.row', special)],
    );
    const specialSelector = stampExactSelector('watchlist.row', special);
    expect(await page.locator(specialSelector).count()).toBe(1);
    expect(await page.locator(specialSelector).first().getAttribute('id')).toBe('special-probe');
    // family() matches only this path's family, not the sibling rowSymbol stamp
    expect(await page.locator(stampFamilySelector('watchlist.row')).count()).toBe(4); // 3 rows + probe
    await page.close();
    served.close();
  });

  test('E2E probe page: no duplicates normally; ?dupe=1 fails naming the exact duplicate values', async () => {
    const served = await serve(join(app.dir, 'dist-e2e'));
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${served.port}/probe.html`);
    await expect(page.locator('#probe-result')).toHaveText('ok', { timeout: 15_000 });
    await page.goto(`http://127.0.0.1:${served.port}/probe.html?dupe=1`);
    await expect(page.locator('#probe-result')).not.toHaveText('ok', { timeout: 15_000 });
    const message = await page.locator('#probe-result').textContent();
    expect(message).toContain('duplicate test ID stamp');
    expect(message).toContain('"pe1.watchlist.list@4:tech"');
    expect(message).toContain('"pe1.watchlist.row@9:tech/AAPL"');
    expect(message).toContain('rendered 2 times');
    await page.close();
    served.close();
  });

  test('production artifacts are clean: no test attributes, no macro residue, no registry, no test runtime, maps sanitized', () => {
    const text = distText(app.dir, 'dist-prod');
    for (const token of ['pe1.', 'data-testid', 'registry.generated', 'stampProps', 'stampId', 'probe.html']) {
      expect(text.includes(token), `prod artifact contains ${token}`).toBe(false);
    }
    // A visible label may spell a stamp call - that is text, not residue.
    expect(text).toContain('Example testIdProps(example)');
    expect(text.split('Example testIdProps(example)').join('').includes('testIdProps')).toBe(false);
    // sourcemaps are published by this build and are sanitized separately
    const assets = join(app.dir, 'dist-prod/assets');
    const maps = readdirSync(assets).filter((f) => f.endsWith('.map'));
    expect(maps.length).toBeGreaterThan(0);
    for (const map of maps) {
      const parsed = JSON.parse(readFileSync(join(assets, map), 'utf8')) as { sourcesContent?: (string | null)[]; names?: string[] };
      expect(parsed.sourcesContent?.every((c) => c === null)).toBe(true);
      expect(parsed.names).toEqual([]);
      const raw = readFileSync(join(assets, map), 'utf8');
      expect(raw.includes('pe1.')).toBe(false);
      expect(raw.includes('testIdProps')).toBe(false);
    }
    // the E2E lane DOES ship the probe entry and the runtime (it is the test build)
    const e2eText = distText(app.dir, 'dist-e2e');
    expect(e2eText).toContain('probe');
    expect(existsSync(join(app.dir, 'dist-e2e/probe.html'))).toBe(true);
    expect(existsSync(join(app.dir, 'dist-prod/probe.html'))).toBe(false);
  });

  test('integration check of the real build entry point: without the plugin, tsc passes but the browser has no macro runtime', async () => {
    // the plugin-less config builds the same sources: tsc was already green, and
    // the production of a bundle succeeds — but at runtime the reserved name is
    // undefined, which is exactly the gap the entry-point check prevents.
    writeFileSync(
      join(app.dir, 'vite.config.noplugin.ts'),
      `import { defineConfig } from 'vite';\nimport react from '@vitejs/plugin-react';\nexport default defineConfig({ plugins: [react()], build: { sourcemap: false } });\n`,
    );
    const direct = spawnSync(
      process.execPath,
      [join(app.dir, 'node_modules/vite/bin/vite.js'), 'build', '--config', 'vite.config.noplugin.ts', '--outDir', 'dist-noplugin2', '--emptyOutDir'],
      { cwd: app.dir, encoding: 'utf8', env: { ...process.env, PE_TESTIDS: 'on' }, timeout: 120_000 },
    );
    expect(direct.status, `plugin-less build failed:\n${direct.stderr}${direct.stdout}`).toBe(0);
    const served = await serve(join(app.dir, 'dist-noplugin2'));
    const page = await browser.newPage();
    const errorEvent = page.waitForEvent('pageerror', { timeout: 15_000 });
    await page.goto(`http://127.0.0.1:${served.port}/`);
    const error = await errorEvent;
    expect(error.message).toContain('testIdProps is not defined');
    await page.close();
    served.close();
  });
});
