/**
 * The board pattern a product needs after a strict build.
 *
 * A drag-and-drop board keys its cards by an identifier the application owns.
 * Info Board's FLIP read `getAttribute('data-testid')` instead: in the E2E lane
 * that is the card id, in production it is `null`, so the reorder compared nothing
 * and the drop did the wrong thing - the same code with two behaviours, and the
 * production one is the bug. This fixture carries the corrected shape (a stable
 * `data-card-id` on the shell, read by the drop handler and compared with the
 * dragged card) and proves it in Chromium in both lanes, with a real drag.
 *
 * It lives outside the manifest suite because the oracle is an interaction:
 * `expect.json` can only read the DOM, not drag a card onto another.
 */

import { test, expect, chromium, type Browser } from '@playwright/test';
import { createServer, type Server } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildLane, generate, scaffold } from './strict-lanes';
import { prepareFixture } from './toolchain';

let browser: Browser;

test.beforeAll(async () => {
  browser = await chromium.launch();
});

test.afterAll(async () => {
  await browser?.close();
});

interface Board {
  /** `data-card-id` of every card, in DOM order. */
  readonly keys: string[];
  /** The stamped attribute of every card, in DOM order. */
  readonly stamped: (string | null)[];
  readonly order: string | null;
  readonly errors: string[];
}

const serve = async (dir: string, lane: string): Promise<{ url: string; close: () => Promise<void> }> => {
  const root = join(dir, lane);
  const server: Server = createServer((req, res) => {
    const rel = req.url === '/' ? 'index.html' : (req.url ?? '').split('?')[0];
    const full = join(root, rel);
    if (!existsSync(full)) {
      res.statusCode = 404;
      res.end();
      return;
    }
    res.setHeader('content-type', full.endsWith('.js') ? 'text/javascript' : full.endsWith('.css') ? 'text/css' : 'text/html');
    res.end(readFileSync(full));
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}/`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
};

/** Opens one lane, reads the board, drags Bravo onto Alpha, reads the board again. */
const observe = async (url: string): Promise<{ before: Board; after: Board }> => {
  const page = await browser.newPage();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const read = async (): Promise<Board> => ({
    keys: await page.$$eval('[data-card-id]', (nodes) => nodes.map((node) => node.getAttribute('data-card-id') ?? '')),
    stamped: await page.$$eval('[data-card-id]', (nodes) => nodes.map((node) => node.getAttribute('data-testid'))),
    order: await page.locator('#order').textContent(),
    errors,
  });
  try {
    await page.goto(url);
    await page.waitForFunction(() => document.querySelectorAll('[data-card-id]').length === 3, undefined, { timeout: 10_000 });
    const before = await read();
    // A real drag: the draggable handle of the second card onto the first card.
    await page.dragAndDrop('[data-card-id="b"] .handle', '[data-card-id="a"]');
    await page.waitForFunction(() => document.getElementById('order')?.textContent === 'b a c', undefined, { timeout: 10_000 });
    const after = await read();
    return { before, after };
  } finally {
    await page.close();
  }
};

test('a board keys its cards by its own attribute, and a real drag reorders them', async () => {
  test.setTimeout(180_000);
  const app = prepareFixture('flip-drag-card-keys');
  try {
    scaffold(app.dir);
    generate(app.dir);

    const prod = buildLane(app.dir, 'prod', {});
    expect(prod.status, `production build failed:\n${prod.output}`).toBe(0);
    const e2e = buildLane(app.dir, 'e2e', { PE_TESTIDS: 'on' });
    expect(e2e.status, `E2E build failed:\n${e2e.output}`).toBe(0);

    const production = await serve(app.dir, 'prod');
    let prodBefore: Board;
    let prodAfter: Board;
    try {
      ({ before: prodBefore, after: prodAfter } = await observe(production.url));
    } finally {
      await production.close();
    }
    const kept = await serve(app.dir, 'e2e');
    let e2eBefore: Board;
    let e2eAfter: Board;
    try {
      ({ before: e2eBefore, after: e2eAfter } = await observe(kept.url));
    } finally {
      await kept.close();
    }

    // The card identity is the application's own attribute, and it is the same in
    // both lanes - that is what a FLIP comparison needs.
    expect(prodBefore.keys).toEqual(['a', 'b', 'c']);
    expect(e2eBefore.keys).toEqual(prodBefore.keys);
    // Production serves no test attribute at all; the E2E lane still stamps.
    expect(prodBefore.stamped).toEqual([null, null, null]);
    expect(e2eBefore.stamped).toEqual(['card-shell-a', 'card-shell-b', 'card-shell-c']);
    // The drag reorders the cards in both lanes, and the reorder is driven by the
    // attribute the application owns.
    expect(prodBefore.order).toBe('a b c');
    expect(prodAfter.order).toBe('b a c');
    expect(e2eAfter.order).toBe('b a c');
    expect([...prodBefore.errors, ...prodAfter.errors, ...e2eBefore.errors, ...e2eAfter.errors]).toEqual([]);

    // The stamp metadata itself leaves the production artifact.
    const html = readFileSync(join(app.dir, 'prod', 'index.html'), 'utf8');
    const script = html.match(/assets\/[^"]+\.js/);
    expect(script, 'the production page ships a script').not.toBeNull();
    const prodJs = readFileSync(join(app.dir, 'prod', script![0]), 'utf8');
    expect(prodJs).not.toContain('card-shell');
    expect(prodJs).not.toContain('data-testid');
    expect(prodJs).toContain('data-card-id');
  } finally {
    app.cleanup();
  }
});
