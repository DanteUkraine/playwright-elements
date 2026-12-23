/**
 * Shared toolchain for the strict-build fixtures.
 *
 * A strict-build fixture needs Vite, React and TypeScript. Installing them per
 * test put the npm registry on the hot path of the narrowest and most important
 * suite, and a registry outage degraded into `test.skip` — a green run with no
 * coverage of the adapter at all. The toolchain is installed once per
 * (spec, Node major, platform), reused by every fixture, and a preparation
 * failure is a hard error.
 *
 * `PE_TESTIDS_TOOLCHAIN=/path/to/toolchain` (a directory whose root holds
 * `node_modules`) skips installation entirely — use it for offline runs.
 *
 * The spec pins two Vite majors: 8.4.1 (the ceiling the rest of the suite
 * builds with) and 5 (the floor of the declared range, `vite5` here). The
 * floor was the version the first adapter tests ran on, and pinning only the
 * current major made that claim untested.
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

const PKG_ROOT = resolve(__dirname, '..');
/**
 * Where installed toolchains live. Default: inside `node_modules/.cache`, so a
 * local run keeps them with the rest of the install. CI points
 * `PE_TESTIDS_TOOLCHAIN_CACHE` outside the repository: `npm ci` deletes
 * `node_modules` wholesale, so a cache restored there is restored only to be
 * removed again, and the lane pays the registry on every run.
 */
const CACHE_ROOT = process.env.PE_TESTIDS_TOOLCHAIN_CACHE
  ? resolve(process.env.PE_TESTIDS_TOOLCHAIN_CACHE)
  : resolve(__dirname, '../../../node_modules/.cache/pe-testids-toolchain');
const FIXTURES = join(__dirname, 'fixtures');

/**
 * Exact specs the fixtures build against; changing them invalidates the cache.
 *
 * Pinned, not floating: a release candidate has to be validated against one set
 * of versions, and `latest`/`^` silently changed the toolchain between runs.
 * Pinning here is about reproducibility, not about narrowing what consumers may
 * install: the package declares no `vite` dependency at all (the adapter is
 * typed structurally) and keeps `typescript` as an optional peer. The floor of
 * the range the docs claim is the `vite5` alias below, and a spec builds it.
 */
export const TOOLCHAIN_SPEC = [
  'vite@8.4.1',
  // The floor of the declared range, under an alias so one install serves both
  // majors and the floor spec does not pay a second `npm install`.
  'vite5@npm:vite@5',
  '@vitejs/plugin-react@6.3.1',
  'react@19.3.1',
  'react-dom@19.3.1',
  'typescript@6.0.3',
  '@types/react@19.3.3',
  '@types/react-dom@19.3.0',
];

const cacheKey = (): string =>
  createHash('sha256')
    .update(
      JSON.stringify({
        spec: TOOLCHAIN_SPEC,
        node: process.versions.node.split('.')[0],
        platform: process.platform,
      }),
    )
    .digest('hex')
    .slice(0, 12);

let toolchain: string | undefined;

const hasVite = (modules: string): boolean => existsSync(join(modules, 'vite/package.json'));

/**
 * Returns the shared toolchain directory: one `node_modules` with Vite, React,
 * TypeScript and this package linked in. Installs on first use, then reuses.
 */
export function prepareToolchain(): string {
  if (toolchain) return toolchain;

  const override = process.env.PE_TESTIDS_TOOLCHAIN;
  const dir = override ? resolve(override) : join(CACHE_ROOT, cacheKey());
  const modules = join(dir, 'node_modules');

  if (!hasVite(modules)) {
    if (override) {
      throw new Error(
        `[testids] PE_TESTIDS_TOOLCHAIN=${dir} is not a prepared toolchain (no node_modules/vite). ` +
          `Point it at a directory built from: npm install ${TOOLCHAIN_SPEC.join(' ')}`,
      );
    }
    // Install into a private staging directory and publish it with a rename:
    // parallel workers may race here, and a half-written toolchain must never
    // be visible under the cache key.
    mkdirSync(CACHE_ROOT, { recursive: true });
    const staging = `${dir}.staging-${process.pid}`;
    rmSync(staging, { recursive: true, force: true });
    mkdirSync(staging, { recursive: true });
    // npm resolves the nearest package.json: without this, the repo root is
    // treated as the parent project and the install walks the whole workspace.
    writeFileSync(join(staging, 'package.json'), JSON.stringify({ name: 'pe-testids-toolchain', private: true }));
    // No `--prefix`: `cwd` already points npm at the staging manifest, and
    // keeping the arguments free of paths means the shell branch below cannot
    // mangle a temp directory whose name contains a space.
    const install = spawnSync('npm', ['install', '--no-audit', '--no-fund', '--loglevel=error', ...TOOLCHAIN_SPEC], {
      cwd: staging,
      encoding: 'utf8',
      timeout: 300_000,
      // Windows ships `npm` as `npm.cmd`, and a spawn without a shell goes
      // straight to CreateProcess, which resolves no PATHEXT: the install died
      // with ENOENT and empty output in every worker.
      shell: process.platform === 'win32',
      windowsHide: true,
    });
    if (install.status !== 0) {
      rmSync(staging, { recursive: true, force: true });
      const spawnError = install.error ? `\n  spawn error: ${install.error.message}` : '';
      throw new Error(
        `[testids] fixture toolchain install failed (exit ${install.status ?? 'null'}` +
          `${install.signal ? `, signal ${install.signal}` : ''}):\n` +
          `  npm install ${TOOLCHAIN_SPEC.join(' ')}\n` +
          `  cwd: ${staging}\n` +
          `${(install.stderr ?? '') + (install.stdout ?? '')}${spawnError}`,
      );
    }
    try {
      renameSync(staging, dir);
    } catch {
      // Another worker published first; keep theirs.
      rmSync(staging, { recursive: true, force: true });
    }
    if (!hasVite(modules)) {
      throw new Error(`[testids] fixture toolchain at ${dir} is incomplete after install (no node_modules/vite)`);
    }
  }

  // The package under test is linked once into the shared tree, so every
  // fixture resolves it exactly as a consumer would.
  const link = join(modules, '@playwright-elements/testids');
  if (!existsSync(link)) {
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(PKG_ROOT, link, 'dir');
  }

  toolchain = dir;
  return dir;
}

/**
 * The Next.js toolchain, kept apart from the Vite one: a Next.js bump must not
 * reinstall Vite, and the Vite specs must not pay for a Next.js install.
 */
export const NEXT_TOOLCHAIN_SPEC = [
  'next@16.4.6',
  'react@19.3.1',
  'react-dom@19.3.1',
  'typescript@6.0.3',
  '@types/react@19.3.3',
  '@types/react-dom@19.3.0',
  // Without it `next build` installs it into the app and prunes the package
  // copy the app was given: Next.js runs `npm install` for missing TypeScript types.
  '@types/node@22.20.8',
];

/**
 * The apps are built inside this directory, and a module whose path has a
 * `node_modules` segment is a dependency to Turbopack and to the analysis
 * alike: the default `node_modules/.cache` would turn every fixture into one.
 */
const NEXT_CACHE_ROOT = process.env.PE_TESTIDS_TOOLCHAIN_CACHE
  ? resolve(process.env.PE_TESTIDS_TOOLCHAIN_CACHE)
  : join(tmpdir(), 'pe-testids-toolchain');

let nextToolchain: string | undefined;

/** Returns the Next.js toolchain directory, installing it on first use. */
export function prepareNextToolchain(): string {
  if (nextToolchain) return nextToolchain;
  const key = createHash('sha256')
    .update(JSON.stringify({ spec: NEXT_TOOLCHAIN_SPEC, node: process.versions.node.split('.')[0], platform: process.platform }))
    .digest('hex')
    .slice(0, 12);
  const dir = join(NEXT_CACHE_ROOT, `next-${key}`);
  if (!existsSync(join(dir, 'node_modules', 'next', 'package.json'))) {
    mkdirSync(NEXT_CACHE_ROOT, { recursive: true });
    const staging = `${dir}.staging-${process.pid}`;
    rmSync(staging, { recursive: true, force: true });
    mkdirSync(staging, { recursive: true });
    writeFileSync(join(staging, 'package.json'), JSON.stringify({ name: 'pe-testids-next-toolchain', private: true }));
    const install = spawnSync('npm', ['install', '--no-audit', '--no-fund', '--loglevel=error', ...NEXT_TOOLCHAIN_SPEC], {
      cwd: staging,
      encoding: 'utf8',
      timeout: 300_000,
      shell: process.platform === 'win32',
      windowsHide: true,
    });
    if (install.status !== 0) {
      rmSync(staging, { recursive: true, force: true });
      throw new Error(`[testids] Next.js toolchain install failed (exit ${install.status ?? 'null'}):\n  npm install ${NEXT_TOOLCHAIN_SPEC.join(' ')}\n${(install.stderr ?? '') + (install.stdout ?? '')}`);
    }
    try {
      renameSync(staging, dir);
    } catch {
      rmSync(staging, { recursive: true, force: true });
    }
    if (!existsSync(join(dir, 'node_modules', 'next', 'package.json'))) {
      throw new Error(`[testids] Next.js toolchain at ${dir} is incomplete after install (no node_modules/next)`);
    }
  }
  nextToolchain = realDir(dir);
  return nextToolchain;
}

/**
 * Copies a Next.js fixture into a directory INSIDE the toolchain, so Next.js,
 * React and Turbopack resolve from the toolchain's `node_modules` without a
 * copy of it, and the project root (the toolchain, which has the lockfile)
 * contains every module the build reads. The package under test is a real
 * copy of the current build in the app's own `node_modules`.
 */
export function prepareNextFixture(name: string): FixtureApp {
  const source = join(FIXTURES, name);
  if (!existsSync(source)) throw new Error(`[testids] unknown fixture "${name}" (expected ${source})`);
  const apps = join(prepareNextToolchain(), 'apps');
  mkdirSync(apps, { recursive: true });
  const dir = realDir(mkdtempSync(join(apps, `${basename(name)}-`)));
  cpSync(source, dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: `pe-${name}`, private: true }));
  const link = join(dir, 'node_modules', '@playwright-elements', 'testids');
  mkdirSync(link, { recursive: true });
  cpSync(join(PKG_ROOT, 'package.json'), join(link, 'package.json'));
  cpSync(join(PKG_ROOT, 'lib'), join(link, 'lib'), { recursive: true });
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export interface FixtureApp {
  /** Absolute path of the fixture copy. */
  readonly dir: string;
  /** Removes the fixture copy. Safe to call twice. */
  cleanup(): void;
}

/**
 * Canonical spelling of a freshly made temp directory. On a Windows runner
 * `tmpdir()` is the 8.3 short form (`C:\Users\RUNNER~1\...`) while Vite's
 * resolver realpaths module ids to the long form (`C:\Users\runneradmin\...`):
 * with both spellings in one build, Vite 5's html pipeline keys its inline
 * proxy map and its emitted asset name off different strings (`No matching
 * HTML proxy module found`, or an emitted fileName of
 * `../../../../../runneradmin/.../index.html`). Spawning the build from the
 * realpathed directory makes root and ids share one spelling on every OS.
 */
export const realDir = (dir: string): string => {
  try {
    return (realpathSync.native ?? realpathSync)(dir);
  } catch {
    return dir;
  }
};

/**
 * Replaces the toolchain's live symlink to this package with a real copy inside
 * a fixture's `node_modules`. Vite resolves the link to its real path, and when
 * that path has no `node_modules` segment (a Windows runner checks the repo out
 * on `D:` while the fixture temp dir lives on `C:`) Vite 5's CommonJS plugin -
 * `include: [/node_modules/]` - never transforms the CJS entry, so rollup fails
 * with `"defineTestId" is not exported by .../lib/index.js`. A real copy keeps
 * the resolved module id under `node_modules` on every OS. The toolchain cache
 * keeps the symlink so fixtures always test the current build; only the
 * per-fixture copy is materialized.
 */
export const materializePackageLink = (dir: string): void => {
  const link = join(dir, 'node_modules/@playwright-elements/testids');
  let target: string;
  try {
    // readlink also answers for a Windows junction, which lstat may not report
    // as a symbolic link; either way the fixture must own a real copy.
    target = readlinkSync(link);
  } catch {
    return; // not a link: nothing to materialize
  }
  const pkg = resolve(dirname(link), target);
  rmSync(link, { force: true });
  // Only what the published package ships: the manifest and the built lib.
  // The repo-only trees (src/, test/) are megabytes per fixture, nothing in a
  // fixture resolves them, and copying them is what pushed the slow runners
  // over the step timeout.
  mkdirSync(link, { recursive: true });
  cpSync(join(pkg, 'package.json'), join(link, 'package.json'));
  cpSync(join(pkg, 'lib'), join(link, 'lib'), { recursive: true, dereference: true });
  // The ambient macro types ship at the package root (types-only export).
  if (existsSync(join(pkg, 'macro.d.ts'))) cpSync(join(pkg, 'macro.d.ts'), join(link, 'macro.d.ts'));
};

/**
 * Copies a fixture from `test/fixtures` into a temp directory and gives it the
 * shared `node_modules`. Each fixture gets its own copy so Vite's optimizer
 * cache and build output never cross between tests or workers.
 */
export function prepareFixture(name: string): FixtureApp {
  const source = join(FIXTURES, name);
  if (!existsSync(source)) {
    throw new Error(`[testids] unknown fixture "${name}" (expected ${source})`);
  }
  const shared = join(prepareToolchain(), 'node_modules');
  const dir = realDir(mkdtempSync(join(tmpdir(), `pe-${basename(name)}-`)));
  cpSync(source, dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: `pe-${name}`, private: true, type: 'module' }));
  cpSync(shared, join(dir, 'node_modules'), { recursive: true, dereference: false });
  materializePackageLink(dir);
  return {
    dir,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}
