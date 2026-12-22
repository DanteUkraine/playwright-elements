/**
 * The Next.js adapter, end to end, on one App Router fixture.
 *
 * The fixture is built by a real `next build` - Turbopack and webpack - with
 * the published `withTestIds`, served by `next start` and read in a browser:
 * the assertions are about the DOM a visitor gets and the files the build
 * wrote, not about the loader's intermediate text. A server component, a
 * client component, a keyed stamp, `next/link` as a forwarding component, a
 * tag typed as tag names and the lane flag itself are all on the one page.
 */

import { test, expect, chromium } from '@playwright/test';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createServer as createNetServer } from 'node:net';
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { prepareNextFixture, prepareNextToolchain, type FixtureApp } from './toolchain';

// A cold cache installs the toolchain on first use (a minute on a Windows runner): here, in each
// worker, not inside the budget of whichever test happens to run first.
test.beforeAll(() => {
  test.setTimeout(300_000);
  prepareNextToolchain();
});

// Every test runs at least one real `next build`: 30-40 s on a CI runner under V8 coverage.
test.describe.configure({ timeout: 120_000 });

const apps: FixtureApp[] = [];

const fixture = (): FixtureApp => {
  const app = prepareNextFixture('next-app');
  apps.push(app);
  return app;
};

test.afterEach(() => {
  while (apps.length) apps.pop()!.cleanup();
});

const nextBin = (): string => join(prepareNextToolchain(), 'node_modules', 'next', 'dist', 'bin', 'next');

const env = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({
  ...process.env,
  // A run of next is a new build, whatever this worker evaluated in-process.
  PE_TESTIDS_NEXT_BUILD: '',
  PE_TESTIDS: '',
  NEXT_TELEMETRY_DISABLED: '1',
  ...extra,
});

const build = (dir: string, bundler: 'turbopack' | 'webpack', extra: Record<string, string> = {}) =>
  spawnSync(process.execPath, [nextBin(), 'build', bundler === 'webpack' ? '--webpack' : '--turbopack'], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 300_000,
    env: env(extra),
  });

const freePort = async (): Promise<number> => {
  const server = createNetServer();
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
  const { port } = server.address() as { port: number };
  await new Promise<void>((done) => server.close(() => done()));
  return port;
};

/** Starts `next start` or `next dev` and resolves once it answers. */
const serve = async (dir: string, command: 'start' | 'dev', extra: Record<string, string> = {}): Promise<{ url: string; child: ChildProcess; log: () => string }> => {
  const port = await freePort();
  const child = spawn(process.execPath, [nextBin(), command, '--hostname', '127.0.0.1', '--port', String(port)], {
    cwd: dir,
    env: env(extra),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout!.on('data', (chunk) => (log += chunk));
  child.stderr!.on('data', (chunk) => (log += chunk));
  const url = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`next ${command} exited ${child.exitCode}:\n${log}`);
    try {
      await fetch(`${url}/other`);
      return { url, child, log: () => log };
    } catch {
      await new Promise((wait) => setTimeout(wait, 250));
    }
  }
  child.kill();
  throw new Error(`next ${command} did not answer in 120 s:\n${log}`);
};

const stop = async (child: ChildProcess): Promise<void> => {
  if (child.exitCode !== null) return;
  const exited = new Promise<void>((done) => child.once('exit', () => done()));
  child.kill();
  await exited;
};

interface Page {
  readonly ids: string[];
  readonly lane: string;
  readonly html: string;
  readonly errors: string[];
}

/** The served HTML, and the DOM once React hydrated it. */
const read = async (url: string): Promise<Page> => {
  const html = await (await fetch(url)).text();
  expect(html, url).toContain('<output>');
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(url);
    await page.locator('section[data-hydrated="yes"]').waitFor();
    const ids = await page.$$eval('[data-testid]', (nodes) =>
      nodes.map((node) => `${node.tagName.toLowerCase()}|${node.getAttribute('data-testid')}`).sort(),
    );
    return { ids, lane: await page.locator('output').innerText(), html, errors };
  } finally {
    await browser.close();
  }
};

/** Every file a build wrote that a server or a browser can load; each of the two trees must hold one. */
const artifacts = (dir: string): string => {
  const files: string[] = [];
  const walk = (current: string): void => {
    for (const name of readdirSync(current)) {
      const path = join(current, name);
      if (statSync(path).isDirectory()) {
        if (name !== 'cache') walk(path);
      } else if (/\.(js|html|rsc|json|body)$/.test(name)) files.push(path);
    }
  };
  for (const part of ['static', 'server']) {
    const before = files.length;
    walk(join(dir, '.next', part));
    expect(files.length, `.next/${part} holds no file a server or a browser loads`).toBeGreaterThan(before);
  }
  return files.map((file) => readFileSync(file, 'utf8')).join('\n');
};

const KEPT = [
  'a|pe1.home.nav',
  'h2|pe1.lane.heading',
  'li|pe1.watchlist.row@4:AAPL',
  'li|pe1.watchlist.row@4:MSFT',
  'main|pe1.home.main',
];

/** A Pages Router page rendered per request, where the server reads the flag at run time. */
const LEGACY_KEPT = ['h1|pe1.lane.heading', 'main|pe1.legacy.main'];

for (const bundler of ['turbopack', 'webpack'] as const) {
  test.describe(`next build with ${bundler}`, () => {
    test('PE_TESTIDS=on keeps every ID in the served HTML and the hydrated DOM, the flag included', async () => {
      const app = fixture();
      const built = build(app.dir, bundler, { PE_TESTIDS: 'on' });
      expect(built.status, built.stderr + built.stdout).toBe(0);
      // Served without PE_TESTIDS: the lane is a property of the build, not of the server's environment.
      const server = await serve(app.dir, 'start');
      try {
        const page = await read(server.url);
        expect(page.ids).toEqual(KEPT);
        for (const id of KEPT) expect(page.html).toContain(`data-testid="${id.split('|')[1]}"`);
        expect(page.lane).toBe('true');
        expect(page.errors).toEqual([]);
        const legacy = await read(`${server.url}/legacy`);
        expect(legacy.ids).toEqual(LEGACY_KEPT);
        expect(legacy.html).toContain('<output>true</output>');
        expect(legacy.errors).toEqual([]);
      } finally {
        await stop(server.child);
      }
    });

    test('a production build ships no ID: not in the HTML, the DOM or any file it wrote', async () => {
      const app = fixture();
      const built = build(app.dir, bundler);
      expect(built.status, built.stderr + built.stdout).toBe(0);
      const written = artifacts(app.dir);
      // The page's own data is in what was read: the absence below is a strip, not an empty read.
      expect(written).toContain('AAPL');
      expect(written).not.toContain('pe1.');
      const server = await serve(app.dir, 'start', { PE_TESTIDS: 'on' });
      try {
        // The caller's spread did reach next/link's <a>: only the attribute it carried is gone.
        expect(await (await fetch(server.url)).text()).toContain('aria-label="Other page"');
        for (const path of ['', '/legacy']) {
          const page = await read(`${server.url}${path}`);
          expect(page.ids, path).toEqual([]);
          expect(page.html, path).not.toContain('data-testid');
          expect(page.html, path).toContain('<output>false</output>');
          expect(page.lane, path).toBe('false');
          expect(page.errors, path).toEqual([]);
        }
      } finally {
        await stop(server.child);
      }
    });

    test('one directory built in turn keeps, strips and keeps again: no lane survives into the next build', async () => {
      test.setTimeout(300_000);
      const app = fixture();
      const lanes = async (extra: Record<string, string>): Promise<{ ids: string[]; lane: string }[]> => {
        const built = build(app.dir, bundler, extra);
        expect(built.status, built.stderr + built.stdout).toBe(0);
        const server = await serve(app.dir, 'start', { PE_TESTIDS: extra.PE_TESTIDS === 'on' ? '' : 'on' });
        try {
          return await Promise.all(['', '/legacy'].map(async (path) => {
            const page = await read(`${server.url}${path}`);
            expect(page.errors, path).toEqual([]);
            return { ids: page.ids, lane: page.lane };
          }));
        } finally {
          await stop(server.child);
        }
      };
      const kept = [{ ids: KEPT, lane: 'true' }, { ids: LEGACY_KEPT, lane: 'true' }];
      expect(await lanes({ PE_TESTIDS: 'on' })).toEqual(kept);
      expect(await lanes({})).toEqual([{ ids: [], lane: 'false' }, { ids: [], lane: 'false' }]);
      const written = artifacts(app.dir);
      expect(written).toContain('AAPL');
      expect(written).not.toContain('pe1.');
      expect(await lanes({ PE_TESTIDS: 'on' })).toEqual(kept);
    });
  });
}

test('a stamp that breaks a rule fails next build before a module compiles, with its coordinates', () => {
  const app = fixture();
  const page = join(app.dir, 'app', 'page.tsx');
  writeFileSync(page, readFileSync(page, 'utf8').replace("<main {...testIdProps('home.main')}>", "<main {...testIdProps('home.main')} {...{ role: 'main' }}>"));
  const built = build(app.dir, 'turbopack');
  expect(built.status).not.toBe(0);
  expect(built.stderr + built.stdout).toMatch(/app\/page\.tsx:13:\d+ \[MACRO_NOT_LAST\]/);
});

test('an opaque spread on next/link, a declared forwarder, fails the build with either bundler', () => {
  test.setTimeout(240_000);
  const app = fixture();
  const page = join(app.dir, 'app', 'page.tsx');
  const original = readFileSync(page, 'utf8');
  const opaque = original.replace('{...omitTestIdAttribute(rest)}', '{...rest}');
  expect(opaque).not.toBe(original);
  writeFileSync(page, opaque);
  const line = opaque.split('\n').findIndex((text) => text.includes('{...rest}')) + 1;
  for (const bundler of ['turbopack', 'webpack'] as const) {
    const built = build(app.dir, bundler);
    expect(built.status, bundler).not.toBe(0);
    expect(built.stderr + built.stdout, bundler).toMatch(new RegExp(`app/page\\.tsx:${line}:\\d+ \\[UNSAFE_SPREAD\\]`));
  }
});

test('a module that imports the generated registry fails the build', () => {
  const app = fixture();
  const cli = spawnSync(process.execPath, [join(__dirname, '..', 'lib', 'cli', 'generate-registry.js'), 'generate', '--forward', 'next/link#default'], {
    cwd: app.dir,
    encoding: 'utf8',
  });
  expect(cli.status, cli.stderr).toBe(0);
  const page = join(app.dir, 'app', 'page.tsx');
  writeFileSync(page, `import { ids } from '../src/testIds/registry.generated';\nconsole.log(ids);\n${readFileSync(page, 'utf8')}`);
  const built = build(app.dir, 'turbopack');
  expect(built.status).not.toBe(0);
  expect(built.stderr + built.stdout).toMatch(/app\/page\.tsx:1:1 \[MACRO_REGISTRY_IMPORT\]/);
});

test('a computed import that reaches the generated registry fails the build on the registry itself', () => {
  test.setTimeout(240_000);
  const app = fixture();
  const cli = spawnSync(process.execPath, [join(__dirname, '..', 'lib', 'cli', 'generate-registry.js'), 'generate', '--forward', 'next/link#default'], {
    cwd: app.dir,
    encoding: 'utf8',
  });
  expect(cli.status, cli.stderr).toBe(0);
  const page = join(app.dir, 'app', 'page.tsx');
  const original = readFileSync(page, 'utf8');
  // The bundler includes every module the template can name; no specifier the guard reads names the registry.
  writeFileSync(page, `const name = String(Date.now() % 2 ? 'registry.generated' : 'none');\nvoid import(\`../src/testIds/\${name}\`);\n${original}`);
  for (const bundler of ['turbopack', 'webpack'] as const) {
    const built = build(app.dir, bundler);
    expect(built.status, bundler).not.toBe(0);
    expect(built.stderr + built.stdout, bundler).toMatch(/src\/testIds\/registry\.generated\.ts:1:1 \[MACRO_REGISTRY_IMPORT\]/);
  }
});

test('a stamp in a module no tsconfig includes fails the build', () => {
  const app = fixture();
  const tsconfig = join(app.dir, 'tsconfig.json');
  const project = JSON.parse(readFileSync(tsconfig, 'utf8')) as { exclude: string[] };
  writeFileSync(tsconfig, JSON.stringify({ ...project, exclude: [...project.exclude, 'outside'] }));
  const outside = join(app.dir, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'Badge.tsx'), "export const Badge = () => <b {...testIdProps('home.badge')}>new</b>;\n");
  const page = join(app.dir, 'app', 'page.tsx');
  writeFileSync(page, `import { Badge } from '../outside/Badge';\n${readFileSync(page, 'utf8').replace('<Lane level={2} />', '<Lane level={2} />\n      <Badge />')}`);
  const built = build(app.dir, 'turbopack');
  expect(built.status).not.toBe(0);
  expect(built.stderr + built.stdout).toMatch(/outside\/Badge\.tsx:1:\d+ \[MACRO_OUT_OF_PROJECT\]/);
});

test('next dev keeps the IDs, and an edit is held to the same rules before it renders', async () => {
  test.setTimeout(240_000);
  const app = fixture();
  const server = await serve(app.dir, 'dev');
  try {
    expect((await read(server.url)).ids).toEqual(KEPT);
    const page = join(app.dir, 'app', 'page.tsx');
    const original = readFileSync(page, 'utf8');
    // A keyed stamp: proving its key needs the checker, which only the dev process holds.
    writeFileSync(page, original.replace("testIdProps('watchlist.row', rowId)", "testIdProps('watchlist.item', rowId)"));
    await expect.poll(async () => (await read(server.url)).ids, { timeout: 60_000 }).toContain('li|pe1.watchlist.item@4:AAPL');
    writeFileSync(page, original.replace('{ rowId }: { rowId: string }', '{ rowId }: { rowId: number }').replace('rowId={symbol}', 'rowId={symbol.length}'));
    await expect.poll(async () => `${await (await fetch(server.url)).text()}\n${server.log()}`, { timeout: 60_000 }).toMatch(/app\/page\.tsx:\d+:\d+ \[MACRO_KEY_TYPE\]/);
    // A rule only the whole project can judge: a path Lane.tsx already declares.
    writeFileSync(page, original.replace("testIdProps('home.main')", "testIdProps('lane.heading')"));
    await expect.poll(async () => `${await (await fetch(server.url)).text()}\n${server.log()}`, { timeout: 60_000 }).toMatch(/\[DUPLICATE_PATH\]/);
  } finally {
    await stop(server.child);
  }
});
