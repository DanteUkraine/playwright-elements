/**
 * Runtime mode in a browser: does a build with no plugin ship the attribute?
 *
 * This is the question the package exists to answer, and until this spec the
 * suite never asked it in a browser. Macro mode was checked in Chromium, the
 * flag was checked in Node, and the seam between them - a bundle that carries
 * the flag module itself - was checked nowhere. A `vite build` of a Vue-shaped
 * app therefore shipped `data-testid` to production while every test passed:
 * the flag aliased `process.env` into a constant, no `define` could match the
 * alias, and a browser with no `process` read the flag as "enabled".
 *
 * Three cells, each a real build of the same fixture, served and opened in a
 * real browser: a production build (strip), a development define (keep), and a
 * production build that was told `PE_TESTIDS=on` (keep - the E2E lane).
 */

import { test, expect, chromium } from '@playwright/test';
import { createServer } from 'node:http';
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { prepareFixture, prepareToolchain } from './toolchain';

// A cold cache installs the toolchain on first use (a minute on a Windows runner): here, in each
// worker, not inside the budget of whichever test happens to run first.
test.beforeAll(() => {
  test.setTimeout(300_000);
  prepareToolchain();
});

const suites: ReturnType<typeof prepareFixture>[] = [];

const fixture = (): ReturnType<typeof prepareFixture> => {
  const app = prepareFixture('runtime-mode');
  suites.push(app);
  return app;
};

test.afterEach(async () => {
  while (suites.length) {
    const app = suites.pop()!;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        rmSync(app.dir, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((wait) => setTimeout(wait, 300));
      }
    }
  }
});

const viteModule = async (): Promise<{
  build: (config: Record<string, unknown>) => Promise<unknown>;
}> =>
  (await import(pathToFileURL(join(prepareToolchain(), 'node_modules', 'vite', 'dist', 'node', 'index.js')).href)) as {
    build: (config: Record<string, unknown>) => Promise<unknown>;
  };

/** Builds the fixture with no plugin - that is the mode under test. */
const build = async (dir: string, define: Record<string, string> = {}): Promise<void> => {
  const vite = await viteModule();
  await vite.build({
    root: dir,
    configFile: false,
    logLevel: 'error',
    define,
    build: { outDir: 'dist', emptyOutDir: true, minify: false },
  });
};

/** Serves `dist/` and returns every element that carries the attribute. */
const dom = async (dir: string): Promise<string[]> => {
  const dist = join(dir, 'dist');
  const server = createServer((request, response) => {
    const url = (request.url ?? '/').split('?')[0];
    const file = join(dist, url === '/' ? 'index.html' : url);
    if (!existsSync(file) || !statSync(file).isFile()) return response.writeHead(404).end();
    response.writeHead(200, { 'content-type': file.endsWith('.html') ? 'text/html' : 'text/javascript' });
    response.end(readFileSync(file));
  });
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
  const { port } = server.address() as { port: number };
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${port}/`);
    // The element is on the page either way: an empty list would pass for the
    // wrong reason.
    await page.locator('main').waitFor();
    return await page.$$eval('[data-testid]', (nodes) =>
      nodes.map((node) => `${node.tagName.toLowerCase()}|${node.getAttribute('data-testid')}`).sort(),
    );
  } finally {
    await browser.close();
    await new Promise<void>((done) => server.close(() => done()));
  }
};

test('a production build with no plugin ships no attribute', async () => {
  test.setTimeout(120_000);
  const app = fixture();
  await build(app.dir);
  expect(await dom(app.dir)).toEqual([]);
});

test('the E2E lane keeps it: PE_TESTIDS=on through a define', async () => {
  test.setTimeout(120_000);
  const app = fixture();
  await build(app.dir, { 'process.env.PE_TESTIDS': '"on"' });
  expect(await dom(app.dir)).toEqual(['main|pe1.board.header']);
});

test('a development define keeps it, so a dev loop needs no plugin', async () => {
  test.setTimeout(120_000);
  const app = fixture();
  await build(app.dir, { 'process.env.NODE_ENV': '"development"' });
  expect(await dom(app.dir)).toEqual(['main|pe1.board.header']);
});
