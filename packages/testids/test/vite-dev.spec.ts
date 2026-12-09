/**
 * The dev server, end to end.
 *
 * A build-time test cannot prove that the editor loop works: Vite serves modules
 * from its own graph, keeps them across requests and invalidates them on a file
 * change. The plugin used to answer with the plan it built at startup, so a
 * request after an edit returned the old text - green tests, stale browser.
 *
 * These tests drive a real `vite dev`: request the transformed module, edit the
 * file (visible text and the stamp), request again, and check the flag matrix
 * (`PE_TESTIDS=off` strips in dev, `PE_TESTIDS=on` keeps the attribute).
 */

import { test, expect } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { scaffold } from './strict-lanes';
import { prepareFixture, type FixtureApp } from './toolchain';

/**
 * The address this harness both binds and requests.
 *
 * Vite passes `host` straight to `listen()`, and its default is `localhost`, so
 * the runner's resolver picked the address family: on a machine that resolves
 * `localhost` to `::1` first, the server came up on `::1` while these tests
 * requested `127.0.0.1` - ready banner, every request refused.
 */
const HOST = '127.0.0.1';

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(0, HOST, () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });

interface DevServer {
  readonly port: number;
  /** GETs a module; a refusal carries the server's own output. */
  request(path: string): Promise<Response>;
  stop(): Promise<void>;
}

/** What the child is doing right now, plus everything it said. */
const describeChild = (child: ChildProcess, log: readonly string[]): string =>
  `${child.exitCode === null ? 'is still running' : `exited with ${child.exitCode}`}:\n${log.join('')}`;

/** Starts `vite dev` on HOST and resolves once it answers a request. */
const startDev = async (dir: string, pe: 'on' | 'off'): Promise<DevServer> => {
  const port = await freePort();
  const env: NodeJS.ProcessEnv = { ...process.env, PE_TESTIDS: pe };
  delete env.NODE_ENV;
  const child: ChildProcess = spawn(
    process.execPath,
    [join(dir, 'node_modules/vite/bin/vite.js'), '--host', HOST, '--port', String(port), '--strictPort'],
    { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const log: string[] = [];
  child.stdout?.on('data', (chunk: Buffer) => log.push(chunk.toString()));
  child.stderr?.on('data', (chunk: Buffer) => log.push(chunk.toString()));

  // Readiness is a request, never the banner: the banner is printed from the URL
  // Vite meant to serve, which says nothing about whether this address answers.
  const deadline = Date.now() + 30_000;
  let refusal = 'no request completed';
  for (;;) {
    if (child.exitCode !== null) {
      child.kill('SIGKILL');
      throw new Error(`vite dev exited with ${child.exitCode} before answering a request:\n${log.join('')}`);
    }
    try {
      const answer = await fetch(`http://${HOST}:${port}/`);
      await answer.text();
      break;
    } catch (error) {
      refusal = error instanceof Error ? error.message : String(error);
    }
    if (Date.now() >= deadline) {
      child.kill('SIGKILL');
      throw new Error(`vite dev did not answer http://${HOST}:${port}/ within 30s (${refusal}):\n${log.join('')}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  return {
    port,
    request: async (path: string): Promise<Response> => {
      try {
        return await fetch(`http://${HOST}:${port}${path}`);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(
          `GET ${path} on http://${HOST}:${port} failed (${detail}); the dev server ${describeChild(child, log)}`,
        );
      }
    },
    stop: () =>
      new Promise<void>((resolve) => {
        if (child.exitCode !== null) {
          resolve();
          return;
        }
        child.once('exit', () => resolve());
        child.kill('SIGTERM');
      }),
  };
};

/** The module source Vite hands the browser. */
const fetchModule = async (server: DevServer, path: string): Promise<string> => {
  const response = await server.request(path);
  expect(response.status, `GET ${path}`).toBe(200);
  return response.text();
};

/**
 * The module text after an edit has been picked up.
 *
 * The file is rewritten on disk, so Vite's watcher and our transform race: one
 * request can still return the previous module. Poll a bounded number of times -
 * a transform that never sees the edit still fails the caller's assertion, while
 * a single request used to fail a different run in three.
 */
const waitForModuleText = async (server: DevServer, path: string, expected: string): Promise<string> => {
  const deadline = Date.now() + 10_000;
  let text = await fetchModule(server, path);
  while (!text.includes(expected) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    text = await fetchModule(server, path);
  }
  return text;
};

let app: FixtureApp | undefined;
let server: DevServer | undefined;

test.afterEach(async () => {
  await server?.stop();
  server = undefined;
  app?.cleanup();
  app = undefined;
});

test('PE_TESTIDS=off strips in dev and never serves a stale module after an edit', async () => {
  test.setTimeout(90_000);
  app = prepareFixture('dev-edit');
  // The plugin reaches the dev server through the fixture's own vite config.
  scaffold(app.dir);
  server = await startDev(app.dir, 'off');
  const file = join(app.dir, 'src', 'App.tsx');

  const before = await fetchModule(server, '/src/App.tsx');
  // The helper is reached through a local re-export, and the stamp is gone.
  expect(before).not.toContain('app-hero');
  expect(before).not.toContain('data-testid');
  expect(before).toContain('Ready');

  writeFileSync(file, readFileSync(file, 'utf8').replace('Ready', 'Updated'));
  const afterText = await waitForModuleText(server, '/src/App.tsx', 'Updated');
  expect(afterText).toContain('Updated');
  expect(afterText).not.toContain('Ready');
  expect(afterText).not.toContain('app-hero');
});

test('PE_TESTIDS=on leaves the stamp untouched in dev and reflects a changed id', async () => {
  test.setTimeout(90_000);
  app = prepareFixture('dev-edit');
  scaffold(app.dir);
  server = await startDev(app.dir, 'on');
  const file = join(app.dir, 'src', 'App.tsx');

  const before = await fetchModule(server, '/src/App.tsx');
  // `on` means the plugin steps aside, so the stamp the app wrote is still there.
  // The attribute itself is emitted by the runtime, not by this module's text.
  expect(before).toContain('app-hero');
  expect(before).toContain('testIdProps');

  writeFileSync(file, readFileSync(file, 'utf8').replace("'app-hero'", "'app-hero-2'"));
  const afterStamp = await waitForModuleText(server, '/src/App.tsx', 'app-hero-2');
  expect(afterStamp).toContain('app-hero-2');
  expect(afterStamp).not.toMatch(/['"]app-hero['"]/);
});

test('macro dev: a duplicate added after startup fails the next request and removing it clears the failure', async () => {
  test.setTimeout(120_000);
  app = prepareFixture('macro-app');
  server = await startDev(app.dir, 'on');
  const watchlist = join(app.dir, 'src', 'Watchlist.tsx');
  const original = readFileSync(watchlist, 'utf8');

  // Baseline: the module transforms and its stamp reaches the browser.
  const before = await fetchModule(server, '/src/Watchlist.tsx');
  expect(before).toContain('__peStampProps');
  expect(before).toContain('watchlist.list');

  // A second declaration of a path App.tsx already declares. `buildStart` ran
  // at startup, so a dev server that answers from the startup plan serves this
  // duplicate happily while the next `vite build` refuses it.
  writeFileSync(watchlist, original.replace("testIdProps('watchlist.list', listId)", "testIdProps('watchlist.root', listId)"));
  // Vite serves the last transform until its watcher invalidates the module, so
  // the request is polled exactly like the edit tests above.
  const deadline = Date.now() + 10_000;
  let duplicate = await server.request('/src/Watchlist.tsx');
  let body = await duplicate.text();
  while (duplicate.status === 200 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    duplicate = await server.request('/src/Watchlist.tsx');
    body = await duplicate.text();
  }
  expect(duplicate.status, body).toBe(500);
  expect(body).toContain('DUPLICATE_PATH');
  expect(body).toContain('watchlist.root');
  expect(body).toContain('src/App.tsx');

  // Removing the duplicate restores the module without restarting the server.
  writeFileSync(watchlist, original);
  const restored = await waitForModuleText(server, '/src/Watchlist.tsx', 'watchlist.list');
  expect(restored).toContain('watchlist.list');
  expect(restored).not.toContain('watchlist.root');
});

test('macro dev: a path moved between two files is judged on the current text', async () => {
  test.setTimeout(120_000);
  app = prepareFixture('macro-app');
  server = await startDev(app.dir, 'on');
  const appFile = join(app.dir, 'src', 'App.tsx');
  const listFile = join(app.dir, 'src', 'Watchlist.tsx');
  const appText = readFileSync(appFile, 'utf8');
  const listText = readFileSync(listFile, 'utf8');

  // Both modules declare their paths in the startup plan.
  expect(await fetchModule(server, '/src/App.tsx')).toContain('watchlist.root');
  expect(await fetchModule(server, '/src/Watchlist.tsx')).toContain('watchlist.list');

  // A releases watchlist.list: its record has to be replaced, not appended.
  writeFileSync(listFile, listText.split('watchlist.list').join('watchlist.extra'));
  const movedAway = await waitForModuleText(server, '/src/Watchlist.tsx', 'watchlist.extra');
  expect(movedAway).not.toContain("'watchlist.list'");

  // B now takes the freed path. A stale record for the OLD text of A would be
  // reported as the other declaration and this request would answer 500.
  writeFileSync(appFile, appText.split('watchlist.root').join('watchlist.list'));
  const deadline = Date.now() + 10_000;
  let response = await server.request('/src/App.tsx');
  let body = await response.text();
  while ((response.status !== 200 || !body.includes('watchlist.list')) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    response = await server.request('/src/App.tsx');
    body = await response.text();
  }
  expect(response.status, body).toBe(200);
  expect(body).toContain('watchlist.list');
  expect(body).not.toContain('DUPLICATE_PATH');

  // The other module still transforms, and the old path is gone from both.
  const watchlist = await waitForModuleText(server, '/src/Watchlist.tsx', 'watchlist.extra');
  expect(watchlist).not.toContain("'watchlist.list'");

  writeFileSync(appFile, appText);
  writeFileSync(listFile, listText);
});

test('macro dev: two edited files are judged on the current set, in BOTH request orders', async () => {
  test.setTimeout(180_000);
  app = prepareFixture('macro-app');
  server = await startDev(app.dir, 'on');
  const appFile = join(app.dir, 'src', 'App.tsx');
  const listFile = join(app.dir, 'src', 'Watchlist.tsx');
  const appText = readFileSync(appFile, 'utf8');
  const listText = readFileSync(listFile, 'utf8');

  /** Both files are saved before anything is requested, as an editor would. */
  const save = (appPath: string, listPath: string): void => {
    writeFileSync(appFile, appText.split('watchlist.root').join(appPath));
    writeFileSync(listFile, listText.split('watchlist.list').join(listPath));
  };
  /** Polls until the module reflects the edit, or the server refuses it. */
  const poll = async (path: string, needle: string): Promise<{ status: number; body: string }> => {
    const deadline = Date.now() + 15_000;
    let response = await server!.request(path);
    let body = await response.text();
    while (!body.includes(needle) && response.status === 200 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      response = await server!.request(path);
      body = await response.text();
    }
    return { status: response.status, body };
  };

  // The startup plan holds one path per file.
  expect(await fetchModule(server, '/src/App.tsx')).toContain('watchlist.root');
  expect(await fetchModule(server, '/src/Watchlist.tsx')).toContain('watchlist.list');

  // Order 1: App.tsx releases `watchlist.root`, Watchlist.tsx takes it, and the
  // TAKER is requested first. Its verdict used to be compared against the
  // previous text of App.tsx (a record nothing had replaced yet), so the module
  // answered 500 DUPLICATE_PATH pointing at a declaration App.tsx no longer had.
  save('watchlist.renamed', 'watchlist.root');
  const taker = await poll('/src/Watchlist.tsx', 'watchlist.root');
  expect(taker.status, taker.body).toBe(200);
  expect(taker.body).not.toContain('DUPLICATE_PATH');
  const releaser = await poll('/src/App.tsx', 'watchlist.renamed');
  expect(releaser.status, releaser.body).toBe(200);
  expect(releaser.body).not.toContain('watchlist.root');

  // Order 2: the roles swap - Watchlist.tsx releases the path, App.tsx takes it
  // back, and again the taker is requested first.
  save('watchlist.root', 'watchlist.extra');
  const takerAgain = await poll('/src/App.tsx', 'watchlist.root');
  expect(takerAgain.status, takerAgain.body).toBe(200);
  expect(takerAgain.body).not.toContain('DUPLICATE_PATH');
  const releaserAgain = await poll('/src/Watchlist.tsx', 'watchlist.extra');
  expect(releaserAgain.status, releaserAgain.body).toBe(200);
  expect(releaserAgain.body).not.toContain("'watchlist.root'");

  // Order 3: the RELEASING file is requested first, and the taker afterwards.
  save('watchlist.third', 'watchlist.root');
  const firstReleaser = await poll('/src/App.tsx', 'watchlist.third');
  expect(firstReleaser.status, firstReleaser.body).toBe(200);
  const laterTaker = await poll('/src/Watchlist.tsx', 'watchlist.root');
  expect(laterTaker.status, laterTaker.body).toBe(200);
  expect(laterTaker.body).not.toContain('DUPLICATE_PATH');

  // A REAL duplicate across the two files still fails, so the pruning did not
  // blind the check: both now declare the same path.
  save('watchlist.third', 'watchlist.third');
  const duplicate = await poll('/src/Watchlist.tsx', 'DUPLICATE_PATH');
  expect(duplicate.status, duplicate.body).toBe(500);
  expect(duplicate.body).toContain('DUPLICATE_PATH');
  expect(duplicate.body).toContain('src/App.tsx');

  writeFileSync(appFile, appText);
  writeFileSync(listFile, listText);
  const restored = await waitForModuleText(server, '/src/App.tsx', 'watchlist.root');
  expect(restored).toContain('watchlist.root');
});
