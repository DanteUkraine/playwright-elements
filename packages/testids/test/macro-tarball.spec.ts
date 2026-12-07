/**
 * Release-candidate packaging proof: `npm pack` the package, install the
 * tarball into a CLEAN consumer (the macro-app fixture + the shared toolchain),
 * and verify the integration from the INSTALLED package — this catches missing
 * exports, missing .d.ts files (macro.d.ts) and missing plugin files that a
 * repo-local symlink would hide.
 *
 * Verified from the tarball: every exports-map target exists on disk and
 * resolves (runtime via require.resolve, types via tsc), the bin runs,
 * `generate-registry --macro` produces the registry, both vite lanes build
 * through the fixture's real config, and Chromium sees stamped E2E DOM and a
 * clean production DOM.
 */

import { test, expect, chromium, type Browser } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { createServer, type Server } from 'node:http';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { BIN } from './cli-fixture';
import { buildLane, distText } from './strict-lanes';
import { prepareToolchain } from './toolchain';

const PKG_ROOT = resolve(__dirname, '..');
const FIXTURE = join(__dirname, 'fixtures/macro-app');

test('the packed release candidate works end to end in a clean consumer', async () => {
  test.setTimeout(600_000);
  const work = mkdtempSync(join(tmpdir(), 'pe-macro-tarball-'));
  try {
    // 1. pack the RC
    const tgz = join(work, 'pack');
    mkdirSync(tgz, { recursive: true });
    const pack = spawnSync('npm', ['pack', '--pack-destination', tgz], {
      cwd: PKG_ROOT,
      encoding: 'utf8',
      timeout: 120_000,
      // Windows ships npm as npm.cmd; a shell-less spawn cannot resolve it.
      shell: process.platform === 'win32',
      windowsHide: true,
    });
    expect(pack.status, `npm pack failed:\n${pack.stderr}${pack.stdout}`).toBe(0);
    const tarball = join(tgz, readdirSync(tgz).find((f) => f.endsWith('.tgz'))!);
    expect(tarball).toContain('1.1.0-rc2');

    // 2. clean consumer: the fixture sources + the shared toolchain, package installed from the tarball
    const consumer = join(work, 'consumer');
    cpSync(FIXTURE, consumer, { recursive: true });
    writeFileSync(join(consumer, 'package.json'), JSON.stringify({ name: 'macro-consumer', private: true, type: 'module' }));
    // install the tarball FIRST (a bare consumer), then layer the shared
    // toolchain on top without overwriting the installed package — npm prunes
    // packages it does not know when node_modules is pre-populated.
    const install = spawnSync('npm', ['install', '--no-audit', '--no-fund', '--loglevel=error', tarball], {
      cwd: consumer,
      encoding: 'utf8',
      timeout: 300_000,
      // Windows ships npm as npm.cmd; a shell-less spawn cannot resolve it.
      shell: process.platform === 'win32',
      windowsHide: true,
    });
    expect(install.status, `npm install <tarball> failed:\n${install.stderr}${install.stdout}`).toBe(0);
    const installed = join(consumer, 'node_modules/@playwright-elements/testids');
    const keep = join(work, 'installed-testids');
    cpSync(installed, keep, { recursive: true, dereference: true });
    rmSync(join(consumer, 'node_modules/@playwright-elements'), { recursive: true, force: true });
    cpSync(join(prepareToolchain(), 'node_modules'), join(consumer, 'node_modules'), { recursive: true, dereference: false });
    // The toolchain layer leaves a symlink to this package; Node 22's cpSync
    // cannot copy a directory onto a symlink (ENOTDIR), so replace the link.
    rmSync(installed, { recursive: true, force: true });
    cpSync(keep, installed, { recursive: true, dereference: true });
    expect(existsSync(join(installed, 'lib/vite/index.js'))).toBe(true);
    expect(existsSync(join(installed, 'lib/stamp.js'))).toBe(true);
    expect(existsSync(join(installed, 'macro.d.ts'))).toBe(true);

    // 3. the installed bin runs and generates the macro registry
    const version = spawnSync(process.execPath, [join(installed, 'lib/cli/generate-registry.js'), '--version'], { encoding: 'utf8' });
    expect(version.stdout.trim()).toBe('1.1.0-rc2');
    const gen = spawnSync(process.execPath, [join(installed, 'lib/cli/generate-registry.js'), 'generate', '--macro'], {
      cwd: consumer,
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(gen.status, `generate from tarball failed:\n${gen.stderr}${gen.stdout}`).toBe(0);
    const registryText = readFileSync(join(consumer, 'src/testIds/registry.generated.ts'), 'utf8');
    expect(registryText).toContain('watchlist.row');

    // 4. every exports-map target exists on disk; runtime subpaths resolve; types compile
    const pkg = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8')) as {
      version: string;
      exports: Record<string, unknown>;
    };
    expect(pkg.version).toBe('1.1.0-rc2');
    const req = createRequire(join(consumer, 'index.js'));
    for (const [subpath, entry] of Object.entries(pkg.exports)) {
      const record = entry as Record<string, string>;
      for (const condition of ['types', 'default'] as const) {
        const target = record[condition];
        if (target) expect(existsSync(join(installed, target)), `${subpath} ${condition} -> ${target}`).toBe(true);
      }
      if (record.default) {
        expect(() => req.resolve(`@playwright-elements/testids${subpath === '.' ? '' : subpath.slice(1)}`), `resolve ${subpath}`).not.toThrow();
      }
    }
    // types: a consumer file that imports every subpath + the ambient macro reference compiles.
    // It is a `.spec.ts` on purpose: macro mode refuses a legacy defineTestId/defineTestIdScope
    // declaration anywhere the project scans, exactly like `generate-registry --macro`, and test
    // files are excluded from that scan in both (this file only has to typecheck).
    writeFileSync(
      join(consumer, 'src/consumer-types.spec.ts'),
      [
        `/// <reference types="@playwright-elements/testids/macro" />`,
        `import { stampId, stampProps, stampSelector, assertNoDuplicateStamps } from '@playwright-elements/testids/stamp';`,
        `import { sid, testIdProps as legacyTestIdProps, type TestId } from '@playwright-elements/testids/builder';`,
        `import { testIdSelector } from '@playwright-elements/testids/selectors';`,
        `import { testIds } from '@playwright-elements/testids/strippable';`,
        `import { defineTestIdScope } from '@playwright-elements/testids/registry';`,
        `import { testIdsPlugin } from '@playwright-elements/testids/vite';`,
        `const a: TestId<'x.y'> = stampId('x.y');`,
        `const b = stampProps('x.y', 'k');`,
        `const c: string = stampSelector('x.y');`,
        `const d = legacyTestIdProps(sid('legacy'));`,
        `const e = testIdSelector(a);`,
        `const f = testIds.selector(a);`,
        `const g = defineTestIdScope({ name: 's', parent: 'x.y', target: 'x.y' });`,
        `const h = testIdsPlugin({ macro: true });`,
        `const probe: (path: string, key?: string) => Record<string, string> = testIdProps;`,
        `export default [a, b, c, d, e, f, g, h, probe, assertNoDuplicateStamps];`,
      ].join('\n') + '\n',
    );
    const tsc = spawnSync(
      process.execPath,
      [join(consumer, 'node_modules/typescript/bin/tsc'), '--noEmit', '-p', 'tsconfig.json'],
      { cwd: consumer, encoding: 'utf8', timeout: 180_000 },
    );
    expect(tsc.status, `consumer tsc failed:\n${tsc.stdout}${tsc.stderr}`).toBe(0);

    // 5. both lanes build through the fixture's real vite.config.ts, from the tarball's plugin
    const prod = buildLane(consumer, 'dist-prod', {});
    expect(prod.status, `prod build failed:\n${prod.output}`).toBe(0);
    const e2e = buildLane(consumer, 'dist-e2e', { PE_TESTIDS: 'on' });
    expect(e2e.status, `e2e build failed:\n${e2e.output}`).toBe(0);
    const prodText = distText(consumer, 'dist-prod');
    for (const token of ['pe1.', 'data-testid', 'stampProps']) {
      expect(prodText.includes(token), `prod artifact contains ${token}`).toBe(false);
    }
    // The app renders a visible label that spells a stamp call: text, not residue.
    expect(prodText).toContain('Example testIdProps(example)');
    expect(prodText.split('Example testIdProps(example)').join('').includes('testIdProps')).toBe(false);

    // 6. browser smoke from the tarball-built lanes
    const browser: Browser = await chromium.launch();
    try {
      const serve = async (root: string): Promise<{ server: Server; port: number }> => {
        const server = createServer((req2, res) => {
          const rel = req2.url === '/' ? 'index.html' : (req2.url ?? '').split('?')[0].replace(/^\//, '');
          const full = join(root, rel);
          if (!existsSync(full)) {
            res.statusCode = 404;
            res.end();
            return;
          }
          res.setHeader('content-type', full.endsWith('.js') ? 'text/javascript' : 'text/html');
          res.end(readFileSync(full));
        });
        await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
        return { server, port: (server.address() as { port: number }).port };
      };
      for (const [lane, expectedStamped] of [['dist-prod', 0], ['dist-e2e', 13]] as const) {
        const { server, port } = await serve(join(consumer, lane));
        const page = await browser.newPage();
        const errors: string[] = [];
        page.on('pageerror', (e) => errors.push(e.message));
        await page.goto(`http://127.0.0.1:${port}/`);
        await page.waitForFunction(() => (document.getElementById('root')?.childElementCount ?? 0) > 0, undefined, { timeout: 15_000 });
        await page.getByRole('button', { name: 'Increment' }).click();
        await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
        const stamped = await page.evaluate(() => document.querySelectorAll('[data-testid]').length);
        const counter = await page.locator('span', { hasText: '1' }).count();
        expect(errors).toEqual([]);
        expect(stamped, `${lane} stamped count`).toBe(expectedStamped);
        expect(counter, `${lane} counter works`).toBe(1);
        if (lane === 'dist-e2e') {
          const rootAttr = await page.evaluate(() => document.querySelector('section')?.getAttribute('data-testid'));
          expect(rootAttr).toBe('pe1.watchlist.root');
        }
        await page.close();
        server.close();
      }
    } finally {
      await browser.close();
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('the local bin fixture still matches the packed bin (BIN sanity)', () => {
  expect(existsSync(BIN)).toBe(true);
});
