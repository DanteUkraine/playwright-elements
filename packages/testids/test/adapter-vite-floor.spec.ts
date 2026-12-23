/**
 * The floor of the declared Vite range, built for real.
 *
 * The suite pins 8.4.1, and a range nobody runs is a range nobody can claim.
 * The adapter's first tests ran on Vite 5 - `realDir` and
 * `materializePackageLink` in the toolchain still carry workarounds written for
 * it - and then the pin moved to 8.4.1 and the floor stopped being exercised.
 * This spec installs the floor beside the ceiling (one `vite5` alias in the
 * toolchain, so both majors arrive in the same install) and builds the same
 * fixture through it, in both lanes.
 *
 * What it proves is the hook surface, not the whole matrix: `buildStart`,
 * `transform` and `generateBundle` behave, the stamp is stripped in a build and
 * kept under `PE_TESTIDS=on`, and the emitted chunk carries no attribute name.
 * The React path stays on the pinned major - the adapter does not know React,
 * and neither does this fixture.
 */

import { test, expect } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { prepareFixture, prepareToolchain } from './toolchain';

// A cold cache installs the toolchain on first use (a minute on a Windows runner): here, in each
// worker, not inside the budget of whichever test happens to run first.
test.beforeAll(() => {
  test.setTimeout(300_000);
  prepareToolchain();
});

const suites: ReturnType<typeof prepareFixture>[] = [];

const fixture = (): ReturnType<typeof prepareFixture> => {
  const app = prepareFixture('no-framework');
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

const floorBin = (): string => join(prepareToolchain(), 'node_modules', 'vite5', 'bin', 'vite.js');

const build = (dir: string, env: Record<string, string> = {}) =>
  spawnSync(process.execPath, [floorBin(), 'build', '--logLevel', 'error'], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 120_000,
    env: { ...process.env, PE_TESTIDS: '', ...env },
  });

/** Every emitted chunk, so an assertion cannot pass on the HTML alone. */
const chunks = (dir: string): string => {
  const assets = join(dir, 'dist', 'assets');
  return readdirSync(assets)
    .filter((name) => name.endsWith('.js'))
    .map((name) => readFileSync(join(assets, name), 'utf8'))
    .join('\n');
};

test('the toolchain installs the floor major the range claims', () => {
  const manifest = JSON.parse(
    readFileSync(join(prepareToolchain(), 'node_modules', 'vite5', 'package.json'), 'utf8'),
  ) as { version: string };
  expect(manifest.version.split('.')[0], `vite5 alias is ${manifest.version}`).toBe('5');
});

test('a production build on the floor strips the attribute and the codec', () => {
  test.setTimeout(120_000);
  const app = fixture();
  const result = build(app.dir);
  expect(result.status, result.stderr).toBe(0);
  const text = chunks(app.dir);
  // The fixture's own text is in the chunk: the build produced the app, and the
  // absence below is a strip rather than an empty bundle.
  expect(text).toContain('AAPL');
  expect(text).not.toContain('data-testid');
  expect(text).not.toContain('pe1.');
  expect(text).not.toContain('board.header');
});

test('PE_TESTIDS=on on the floor keeps the values the stamps declare', () => {
  test.setTimeout(120_000);
  const app = fixture();
  const result = build(app.dir, { PE_TESTIDS: 'on' });
  expect(result.status, result.stderr).toBe(0);
  const text = chunks(app.dir);
  expect(text).toContain('stampProps');
  expect(text).toContain('pe1.');
  expect(text).toContain('board.header');
});
