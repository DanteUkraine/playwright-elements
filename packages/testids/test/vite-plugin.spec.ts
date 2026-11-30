import { test, expect, chromium, type Browser } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { BIN } from './cli-fixture';

const FIXTURE = resolve(__dirname, 'fixtures/strict-app');
const PKG = resolve(__dirname, '..');

// Every string that must NOT appear anywhere in a strict production build:
// test ID values/prefixes/paths, attribute names, helper names, library
// internals, registry/scope/codec metadata, and brand markers.
const RESIDUE_MARKERS = [
  'data-testid',
  'data-pw',
  'weather-hero',
  'weather-retry',
  'weather-location-name',
  'weather-hero-w1',
  'crypto-spark-point',
  'weatherHeroLocation',
  'defineTestId',
  'defineTestIdScope',
  'testIdProps',
  'testIdValue',
  'testIdSelector',
  'testIdPrefixSelector',
  'assertNoPrefixCollisions',
  'bareFactory',
  'isIdFactory',
  'selectorScopes',
  'testIdAttribute',
  'encodeKeyV1',
  'v1s3',
  'pe/testids',
  '__testIdBrand',
  '__testIdScopeBrand',
];

const CONTROL_PATTERNS = [
  'weather-retry',
  'weather-location-name',
  'weather-hero-w1',
  'data-testid',
  'testIdProps',
  'defineTestId',
];

let appDir: string | undefined;
let installFailed = false;

function prepareApp(): string {
  if (appDir) return appDir;
  const dir = mkdtempSync(join(tmpdir(), 'pe-vite-fixture-'));
  cpSync(FIXTURE, dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'strict-fixture', private: true, type: 'module' }));
  const install = spawnSync('npm', ['install', '--no-audit', '--no-fund', '--loglevel=error', 'vite@^8', '@vitejs/plugin-react@latest', 'react@^19', 'react-dom@^19', 'typescript@~6.0'], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 240_000,
  });
  if (install.status !== 0) {
    installFailed = true;
    return dir;
  }
  mkdirSync(join(dir, 'node_modules/@playwright-elements'), { recursive: true });
  symlinkSync(PKG, join(dir, 'node_modules/@playwright-elements/testids'), 'dir');
  // Run the real CLI in the fixture app to produce the generated registry —
  // the full chain (declarations -> generate-registry -> vite build) is tested.
  const gen = spawnSync(process.execPath, [BIN, 'generate'], { cwd: dir, encoding: 'utf8', timeout: 60_000 });
  if (gen.status !== 0) {
    installFailed = true;
    return dir;
  }
  appDir = dir;
  return dir;
}

function viteBuild(dir: string, env: Record<string, string> = {}): { status: number; stderr: string } {
  const result = spawnSync(process.execPath, [join(dir, 'node_modules/vite/bin/vite.js'), 'build'], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, ...env },
    timeout: 120_000,
  });
  return { status: result.status ?? -1, stderr: result.stderr + (result.stdout ?? '') };
}

function distText(dir: string): string {
  const assets = join(dir, 'dist/assets');
  const parts: string[] = [];
  const walk = (d: string): void => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const full = join(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else parts.push(readFileSync(full, 'utf8'));
    }
  };
  if (existsSync(assets)) walk(assets);
  if (existsSync(join(dir, 'dist/index.html'))) parts.push(readFileSync(join(dir, 'dist/index.html'), 'utf8'));
  return parts.join('\n');
}

function mapLeaks(dir: string): string[] {
  const assets = join(dir, 'dist/assets');
  const leaks: string[] = [];
  if (!existsSync(assets)) return leaks;
  for (const entry of readdirSync(assets)) {
    if (!entry.endsWith('.map')) continue;
    const map = JSON.parse(readFileSync(join(assets, entry), 'utf8'));
    for (const [i, content] of (map.sourcesContent ?? []).entries()) {
      if (content && /defineTestId|testIdProps|data-testid|weather-retry|weather-location-name/.test(content)) {
        leaks.push(map.sources[i]);
      }
    }
  }
  return leaks;
}

async function withPage<T>(dir: string, fn: (page: import('@playwright/test').Page, port: number) => Promise<T>, browser: Browser): Promise<T> {
  const server: Server = createServer((req, res) => {
    const rel = req.url === '/' ? 'index.html' : (req.url ?? '').split('?')[0];
    const full = join(dir, 'dist', rel);
    if (!existsSync(full)) {
      res.statusCode = 404;
      res.end();
      return;
    }
    res.setHeader('content-type', full.endsWith('.js') ? 'text/javascript' : 'text/html');
    res.end(readFileSync(full));
  });
  await new Promise<void>((r) => server.listen(0, r));
  const port = (server.address() as { port: number }).port;
  const page = await browser.newPage();
  try {
    return await fn(page, port);
  } finally {
    await page.close();
    server.close();
  }
}

test.describe('testIdsPlugin({ strip: "strict" }) — real Vite build', () => {
  let browser: Browser;

  test.beforeAll(async () => {
    prepareApp();
    browser = await chromium.launch();
  });
  test.afterAll(async () => {
    await browser?.close();
    if (appDir) rmSync(appDir, { recursive: true, force: true });
  });

  test('apply() flag matrix matches the emitter priority', () => {
    const { testIdsPlugin } = require('../lib/vite/index.js');
    const plugin = testIdsPlugin({ strip: 'strict' });
    const saved = process.env.PE_TESTIDS;
    try {
      delete process.env.PE_TESTIDS;
      expect(plugin.apply({ root: '/x', command: 'build' }, { command: 'build' })).toBe(true);
      expect(plugin.apply({ root: '/x', command: 'serve' }, { command: 'serve' })).toBe(false);
      process.env.PE_TESTIDS = 'on';
      expect(plugin.apply({ root: '/x', command: 'build' }, { command: 'build' })).toBe(false);
      process.env.PE_TESTIDS = 'off';
      expect(plugin.apply({ root: '/x', command: 'serve' }, { command: 'serve' })).toBe(true);
    } finally {
      if (saved === undefined) delete process.env.PE_TESTIDS;
      else process.env.PE_TESTIDS = saved;
    }
    expect(testIdsPlugin({}).apply({ root: '/x', command: 'build' }, { command: 'build' })).toBe(false);
    expect(() => testIdsPlugin({ attribute: 'Testid' })).toThrow();
  });

  test('strict production build: artifacts carry no test metadata; DOM has no attribute; behavior intact', async () => {
    test.skip(installFailed, 'npm registry unavailable');
    const dir = prepareApp();
    const build = viteBuild(dir);
    expect(build.status).toBe(0);
    const text = distText(dir);
    for (const pattern of CONTROL_PATTERNS) expect(text).not.toContain(pattern);
    expect(text).toContain('__booted'); // unrelated side effect preserved
    expect(text).toContain('Retry'); // UI text preserved
    expect(mapLeaks(dir)).toEqual([]); // source maps do not return removed text

    await withPage(dir, async (page, port) => {
      await page.goto(`http://127.0.0.1:${port}/`);
      expect(await page.locator('section').getAttribute('data-testid')).toBeNull();
      expect(await page.locator('p').getAttribute('data-testid')).toBeNull();
      expect(await page.locator('button').getAttribute('data-testid')).toBeNull();
      expect(await page.evaluate(() => (globalThis as Record<string, unknown>).__booted)).toBe(true);
      await page.locator('button').click(); // onClick survived stripping
      expect(await page.locator('span').textContent()).toBe('ok');
    }, browser);
  });

  test('strict build leaves ZERO test-ID residue in every artifact (js/css/html/maps)', () => {
    test.skip(installFailed, 'npm registry unavailable');
    const dir = prepareApp();
    const build = viteBuild(dir);
    expect(build.status).toBe(0);
    expect(build.stdout ?? '').not.toContain('weather');
    const text = distText(dir); // all dist files, including raw .map text
    for (const marker of RESIDUE_MARKERS) expect(text).not.toContain(marker);
    // Source maps are fully sanitized: no original text, no identifier names.
    const assets = join(dir, 'dist/assets');
    for (const entry of readdirSync(assets)) {
      if (!entry.endsWith('.map')) continue;
      const map = JSON.parse(readFileSync(join(assets, entry), 'utf8'));
      expect(map.sourcesContent.every((c: string | null) => c === null)).toBe(true);
      expect(map.names).toEqual([]);
    }
    // Sanity: the bundle was really scanned (app code and unrelated effect present).
    expect(text).toContain('__booted');
    expect(text).toContain('Retry');
    // The generated registry module left no chunk behind: only the app entry exists.
    const jsChunks = readdirSync(assets).filter((f) => f.endsWith('.js'));
    expect(jsChunks.length).toBe(1);
  });

  test('production build with PE_TESTIDS=on keeps the attributes (E2E lane)', async () => {
    test.skip(installFailed, 'npm registry unavailable');
    const dir = prepareApp();
    const build = viteBuild(dir, { PE_TESTIDS: 'on' });
    expect(build.status).toBe(0);
    const text = distText(dir);
    expect(text).toContain('data-testid');
    expect(text).toContain('weather-hero');

    await withPage(dir, async (page, port) => {
      await page.goto(`http://127.0.0.1:${port}/`);
      expect(await page.locator('section').getAttribute('data-testid')).toBe('weather-hero-w1');
      expect(await page.locator('p').getAttribute('data-testid')).toBe('weather-location-name');
      expect(await page.locator('button').getAttribute('data-testid')).toBe('weather-retry-w1');
      await page.locator('button').click();
      expect(await page.locator('span').textContent()).toBe('ok');
    }, browser);
  });

  const negatives: Record<string, { app: string; code: string }> = {
    raw: {
      code: 'RAW_ATTRIBUTE',
      app: `import { defineTestId, testIdProps } from '@playwright-elements/testids'
const id = defineTestId('weather.hero', { type: 'factory' })
export default function App() {
  return <section {...testIdProps(id('w1'))}><button data-testid="raw-btn">x</button></section>
}
`,
    },
    sideeffect: {
      code: 'SIDE_EFFECT',
      app: `import { testIdProps } from '@playwright-elements/testids'
declare const compute: () => string
export default function App() {
  return <button {...testIdProps(compute())}>x</button>
}
`,
    },
    business: {
      code: 'TESTID_IN_BUSINESS_CODE',
      app: `import { defineTestId } from '@playwright-elements/testids'
const id = defineTestId('weather.hero', { type: 'factory' })
export default function App() {
  console.log('business use', id('w1'))
  return <div />
}
`,
    },
  };

  for (const [name, { app, code }] of Object.entries(negatives)) {
    test(`negative: ${name} fails the strict build with coordinates`, () => {
      test.skip(installFailed, 'npm registry unavailable');
      const dir = prepareApp();
      writeFileSync(join(dir, 'src/App.tsx'), app);
      rmSync(join(dir, 'dist'), { recursive: true, force: true });
      const build = viteBuild(dir);
      expect(build.status).not.toBe(0);
      expect(build.stderr).toContain(code);
      expect(build.stderr).toMatch(/src\/App\.tsx:\d+:\d+/);
      writeFileSync(join(dir, 'src/App.tsx'), readFileSync(join(FIXTURE, 'src/App.tsx'), 'utf8'));
    });
  }

  test('custom attribute data-pw is policed and stripped in strict', () => {
    test.skip(installFailed, 'npm registry unavailable');
    const dir = prepareApp();
    writeFileSync(join(dir, 'vite.config.ts'), `import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { testIdsPlugin } from '@playwright-elements/testids/vite';

export default defineConfig({
  plugins: [testIdsPlugin({ strip: 'strict', attribute: 'data-pw' }), react()],
});
`);
    writeFileSync(join(dir, 'src/App.tsx'), `import { defineTestId, testIdProps } from '@playwright-elements/testids'
const id = defineTestId('weather.hero', { type: 'factory' })
export default function App() {
  return <section {...testIdProps(id('w1'), 'data-pw')}><p>Kyiv</p></section>
}
`);
    rmSync(join(dir, 'dist'), { recursive: true, force: true });
    const build = viteBuild(dir);
    expect(build.status).toBe(0);
    expect(distText(dir)).not.toContain('data-pw');
    // restore
    writeFileSync(join(dir, 'src/App.tsx'), readFileSync(join(FIXTURE, 'src/App.tsx'), 'utf8'));
    writeFileSync(join(dir, 'vite.config.ts'), readFileSync(join(FIXTURE, 'vite.config.ts'), 'utf8'));
  });
});
