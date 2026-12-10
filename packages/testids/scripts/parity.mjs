#!/usr/bin/env node
/**
 * Macro-mode parity harness (not published: `files` in package.json excludes
 * `scripts/`).
 *
 * Builds the SAME three-component fixture app twice — once against the
 * published baseline (`@playwright-elements/testids@1.1.0-rc2`) and once
 * against the tarball packed from this working tree — in the same lane, and
 * compares what the build produced:
 *
 *   - the `data-testid` values the rendered DOM carries, per selector
 *   - how many of them there are
 *   - whether `pe1.` survives in the emitted chunks
 *   - the artifact-scan verdict (the build exits non-zero on a retained ID)
 *   - the rendered DOM snapshot
 *
 * Both lanes are compared, because a strip-only comparison is vacuous: the
 * emitting lane (`PE_TESTIDS=on`) is where a changed value would show up, and
 * the strip lane is where a chunk that kept one would show up.
 *
 * Macro mode may differ between two releases only by the removal of a deleted
 * feature. Anything else is a regression and exits 1.
 *
 * Usage:
 *   node scripts/parity.mjs
 *   PE_TESTIDS_TOOLCHAIN=/path/to/toolchain node scripts/parity.mjs
 *   PARITY_BASELINE=1.1.0-rc2 PARITY_CANDIDATE_ARGS='' node scripts/parity.mjs
 *
 * The toolchain is the Vite/React/TypeScript install the strict-lane fixtures
 * already use (test/toolchain.ts). No dependency is added to the repository:
 * the temp apps link the cached toolchain and npm-install only the two copies
 * of this package.
 */

import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = resolve(HERE, '..');
const REPO_ROOT = resolve(PKG_ROOT, '..', '..');
const CACHE_ROOT = join(REPO_ROOT, 'node_modules', '.cache', 'pe-testids-toolchain');

const BASELINE = process.env.PARITY_BASELINE ?? '1.1.0-rc2';
/**
 * The plugin call each side writes. Today both sides take the 1.x spelling;
 * the v2 candidate takes no options. Keeping this explicit is what lets the
 * harness survive the surface deletion instead of encoding one release's
 * spelling in the fixture.
 */
const BASELINE_ARGS = process.env.PARITY_BASELINE_ARGS ?? '{ macro: true }';
const CANDIDATE_ARGS = process.env.PARITY_CANDIDATE_ARGS ?? '{ macro: true }';

const run = (cmd, args, cwd, env = {}) => {
  const result = spawnSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    timeout: 600_000,
    shell: process.platform === 'win32',
    windowsHide: true,
    env: { ...process.env, ...env },
  });
  return {
    ok: result.status === 0,
    status: result.status,
    output: `${result.stdout ?? ''}${result.stderr ?? ''}`,
  };
};

const toolchain = () => {
  const override = process.env.PE_TESTIDS_TOOLCHAIN;
  if (override) return join(resolve(override), 'node_modules');
  if (!existsSync(CACHE_ROOT)) {
    throw new Error(`no cached fixture toolchain under ${CACHE_ROOT}; run the package suite once, or set PE_TESTIDS_TOOLCHAIN`);
  }
  const candidates = readdirSync(CACHE_ROOT)
    .map((name) => join(CACHE_ROOT, name, 'node_modules'))
    .filter((dir) => existsSync(join(dir, 'vite', 'package.json')))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  if (!candidates.length) throw new Error(`no prepared toolchain under ${CACHE_ROOT}; set PE_TESTIDS_TOOLCHAIN`);
  return candidates[0];
};

/** Links every top-level toolchain package into `modules`, scopes included. */
const linkToolchain = (modules, source) => {
  for (const name of readdirSync(source)) {
    if (name === '@playwright-elements' || name === '.bin' || name === '.package-lock.json') continue;
    if (name.startsWith('@')) {
      mkdirSync(join(modules, name), { recursive: true });
      for (const child of readdirSync(join(source, name))) {
        symlinkSync(join(source, name, child), join(modules, name, child), 'dir');
      }
      continue;
    }
    symlinkSync(join(source, name), join(modules, name), 'dir');
  }
};

const FIXTURE_FILES = {
  'index.html': `<!doctype html>
<html lang="en">
  <body>
    <div id="root"></div>
    <script type="module" src="/src/main.tsx"></script>
  </body>
</html>
`,
  'src/main.tsx': `import { createRoot } from 'react-dom/client';
import { App } from './App';

createRoot(document.getElementById('root')!).render(<App />);
`,
  'src/App.tsx': `import type { ComponentProps } from 'react';
import { omitTestIdAttribute } from '@playwright-elements/testids/strippable';

function BoardHeader() {
  return <header {...testIdProps('board.header')}>Board</header>;
}

function WatchlistRow({ rowId, symbol }: { rowId: string; symbol: string }) {
  return <li {...testIdProps('watchlist.row', rowId)}>{symbol}</li>;
}

function Panel({ title, ...rest }: { title: string } & ComponentProps<'section'>) {
  return (
    <section {...omitTestIdAttribute(rest)} {...testIdProps('panel.root')}>
      {title}
    </section>
  );
}

export function App() {
  return (
    <main>
      <BoardHeader />
      <ul>
        <WatchlistRow rowId="AAPL" symbol="AAPL" />
        <WatchlistRow rowId="MSFT" symbol="MSFT" />
      </ul>
      <Panel title="Panel" />
    </main>
  );
}
`,
};

const writeApp = (dir, args) => {
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'parity-app', private: true, type: 'module' }, null, 2));
  writeFileSync(
    join(dir, 'vite.config.ts'),
    `import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { testIdsPlugin } from '@playwright-elements/testids/vite';

export default defineConfig({ plugins: [testIdsPlugin(${args}), react()] });
`,
  );
  for (const [file, contents] of Object.entries(FIXTURE_FILES)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), contents);
  }
};

const installPackage = (dir, spec) => {
  const result = run('npm', ['install', '--no-audit', '--no-fund', '--no-save', '--no-package-lock', '--loglevel=error', spec], dir);
  if (!result.ok) throw new Error(`npm install ${spec} failed in ${dir}:\n${result.output}`);
};

const readDist = (dir) => {
  const files = [];
  const walk = (current) => {
    for (const name of readdirSync(current)) {
      const path = join(current, name);
      if (statSync(path).isDirectory()) walk(path);
      else files.push(path);
    }
  };
  const dist = join(dir, 'dist');
  if (existsSync(dist)) walk(dist);
  return files.map((path) => ({ path: path.slice(dir.length + 1), text: readFileSync(path, 'utf8') }));
};

const serveDist = async (dist) => {
  const server = createServer((req, res) => {
    const url = (req.url ?? '/').split('?')[0];
    const file = join(dist, url === '/' ? 'index.html' : url);
    if (!existsSync(file) || !statSync(file).isFile()) {
      res.writeHead(404).end();
      return;
    }
    const type = file.endsWith('.html') ? 'text/html' : file.endsWith('.js') ? 'text/javascript' : 'application/octet-stream';
    res.writeHead(200, { 'content-type': type });
    res.end(readFileSync(file));
  });
  await new Promise((ready) => server.listen(0, '127.0.0.1', ready));
  return { url: `http://127.0.0.1:${server.address().port}/`, close: () => new Promise((done) => server.close(done)) };
};

const snapshot = async (dist) => {
  const { chromium } = await import('@playwright/test');
  const server = await serveDist(dist);
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.goto(server.url);
    const attributes = await page.$$eval('[data-testid]', (nodes) =>
      nodes.map((node) => `${node.tagName.toLowerCase()}|${node.getAttribute('data-testid')}`).sort(),
    );
    const body = await page.evaluate(() => globalThis.document.body.innerHTML.replace(/\s+/g, ' ').trim());
    return { attributes, body };
  } finally {
    await browser.close();
    await server.close();
  }
};

/**
 * `pe1.` is the codec's prefix, and it ships as a bare literal in the runtime
 * module: a complete value is assembled at run time, so hunting for
 * `pe1.<path>` would report "no codec" for a bundle that carries it. Both
 * numbers are measured — how many chunks carry the prefix, and which complete
 * values (if any) a minifier folded into the text.
 */
const valuesIn = (chunks) => {
  const withPrefix = chunks.filter((chunk) => chunk.text.includes('pe1.')).map((chunk) => chunk.path);
  const values = new Set();
  for (const chunk of chunks) for (const match of chunk.text.matchAll(/pe1\.[a-zA-Z0-9._@:-]+/g)) values.add(match[0]);
  return { withPrefix, values: [...values].sort() };
};

const main = async () => {
  const source = toolchain();
  const work = mkdtempSync(join(tmpdir(), 'pe-testids-parity-'));
  const baseline = join(work, 'baseline');
  const candidate = join(work, 'candidate');
  const packed = join(work, 'packed');
  for (const dir of [baseline, candidate, packed]) mkdirSync(join(dir, 'node_modules'), { recursive: true });

  const build = run('npm', ['run', 'build', '--silent'], PKG_ROOT);
  if (!build.ok) throw new Error(`package build failed:\n${build.output}`);
  const pack = run('npm', ['pack', '--pack-destination', packed, '--silent'], PKG_ROOT);
  if (!pack.ok) throw new Error(`npm pack failed:\n${pack.output}`);
  const tarball = join(packed, readdirSync(packed).find((name) => name.endsWith('.tgz')) ?? '');

  const sides = [
    { name: 'baseline', dir: baseline, spec: `@playwright-elements/testids@${BASELINE}`, args: BASELINE_ARGS },
    { name: 'candidate', dir: candidate, spec: tarball, args: CANDIDATE_ARGS },
  ];

  const lanes = { strip: {}, emit: {} };
  for (const side of sides) {
    installPackage(side.dir, side.spec);
    linkToolchain(join(side.dir, 'node_modules'), source);
    writeApp(side.dir, side.args);
    for (const [lane, env] of [
      ['strip', { PE_TESTIDS: '' }],
      ['emit', { PE_TESTIDS: 'on' }],
    ]) {
      const built = run('node', [join(source, 'vite', 'bin', 'vite.js'), 'build', '--logLevel', 'error'], side.dir, env);
      const chunks = readDist(side.dir);
      const dist = join(side.dir, 'dist');
      const dom = existsSync(join(dist, 'index.html')) ? await snapshot(dist) : { attributes: [], body: '' };
      lanes[lane][side.name] = {
        version: JSON.parse(readFileSync(join(side.dir, 'node_modules', '@playwright-elements', 'testids', 'package.json'), 'utf8')).version,
        build: built.ok ? 'clean' : `FAILED (exit ${built.status})`,
        scan: built.ok && !/RETAINED_|UNANALYZED_/.test(built.output) ? 'clean' : 'reported',
        attributes: dom.attributes,
        count: dom.attributes.length,
        pe1: valuesIn(chunks).withPrefix,
        values: valuesIn(chunks).values,
        body: dom.body,
      };
      rmSync(dist, { recursive: true, force: true });
    }
  }

  const keys = ['build', 'scan', 'count', 'pe1', 'values', 'attributes', 'body'];
  let same = true;
  for (const lane of ['strip', 'emit']) {
    const baselineSide = lanes[lane].baseline;
    const candidateSide = lanes[lane].candidate;
    console.log(`\n### lane: ${lane === 'emit' ? 'PE_TESTIDS=on (E2E)' : 'vite build (strip)'}`);
    console.log(`baseline  @playwright-elements/testids@${baselineSide.version}  plugin${BASELINE_ARGS}`);
    console.log(`candidate packed ${candidateSide.version}                    plugin${CANDIDATE_ARGS}`);
    console.log('');
    console.log('| field | baseline | candidate | verdict |');
    console.log('|---|---|---|---|');
    for (const key of keys) {
      const value = (side) => {
        const raw = side[key];
        if (Array.isArray(raw)) return raw.length ? raw.join('<br>') : '(none)';
        if (key === 'body') return String(raw).length > 90 ? `${String(raw).slice(0, 90)}…` : String(raw) || '(none)';
        return String(raw);
      };
      const equal = JSON.stringify(baselineSide[key]) === JSON.stringify(candidateSide[key]);
      if (!equal) same = false;
      console.log(`| ${key} | ${value(baselineSide)} | ${value(candidateSide)} | ${equal ? 'same' : 'DIFFERS'} |`);
    }
  }

  console.log('');
  console.log(same ? 'PARITY: identical in macro mode (both lanes)' : 'PARITY: DIFFERS — inspect the rows marked DIFFERS');
  if (!same) process.exitCode = 1;
  rmSync(work, { recursive: true, force: true });
};

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 2;
});
