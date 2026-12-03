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

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });

interface DevServer {
  readonly port: number;
  stop(): Promise<void>;
}

/** Starts `vite dev` and resolves once it announces its URL. */
const startDev = async (dir: string, pe: 'on' | 'off'): Promise<DevServer> => {
  const port = await freePort();
  const env: NodeJS.ProcessEnv = { ...process.env, PE_TESTIDS: pe };
  delete env.NODE_ENV;
  const child: ChildProcess = spawn(
    process.execPath,
    [join(dir, 'node_modules/vite/bin/vite.js'), '--port', String(port), '--strictPort'],
    { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const log: string[] = [];
  const ready = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`vite dev did not start:\n${log.join('')}`)), 30_000);
    // Vite colours its banner, so the escape sequences sit between the word and
    // the colon; strip them before looking for the announced URL.
    // eslint-disable-next-line no-control-regex -- ANSI colour codes start with ESC
    const plain = (): string => log.join('').replace(/\u001b\[[0-9;]*m/g, '');
    const onData = (chunk: Buffer): void => {
      log.push(chunk.toString());
      if (plain().includes(`http://localhost:${port}/`)) {
        clearTimeout(timer);
        resolve();
      }
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`vite dev exited with ${code}:\n${log.join('')}`));
    });
  });
  try {
    await ready;
  } catch (error) {
    child.kill('SIGKILL');
    throw error;
  }
  return {
    port,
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
const fetchModule = async (port: number, path: string): Promise<string> => {
  const response = await fetch(`http://127.0.0.1:${port}${path}`);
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
const waitForModuleText = async (port: number, path: string, expected: string): Promise<string> => {
  const deadline = Date.now() + 10_000;
  let text = await fetchModule(port, path);
  while (!text.includes(expected) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    text = await fetchModule(port, path);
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

  const before = await fetchModule(server.port, '/src/App.tsx');
  // The helper is reached through a local re-export, and the stamp is gone.
  expect(before).not.toContain('app-hero');
  expect(before).not.toContain('data-testid');
  expect(before).toContain('Ready');

  writeFileSync(file, readFileSync(file, 'utf8').replace('Ready', 'Updated'));
  const afterText = await waitForModuleText(server.port, '/src/App.tsx', 'Updated');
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

  const before = await fetchModule(server.port, '/src/App.tsx');
  // `on` means the plugin steps aside, so the stamp the app wrote is still there.
  // The attribute itself is emitted by the runtime, not by this module's text.
  expect(before).toContain('app-hero');
  expect(before).toContain('testIdProps');

  writeFileSync(file, readFileSync(file, 'utf8').replace("'app-hero'", "'app-hero-2'"));
  const afterStamp = await waitForModuleText(server.port, '/src/App.tsx', 'app-hero-2');
  expect(afterStamp).toContain('app-hero-2');
  expect(afterStamp).not.toMatch(/['"]app-hero['"]/);
});
