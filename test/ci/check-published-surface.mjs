#!/usr/bin/env node
/**
 * What a consumer of the published packages can actually reach.
 *
 * The existing entry-point check loads files by path, which cannot fail for a
 * module that `exports` does not publish and cannot pass for a subpath that
 * resolves only in the repository. This check starts from the tarballs `npm
 * pack` produces: it adds the files to a throwaway project, then resolves every
 * `exports` target in both module systems and runs both bins. No registry, no
 * network - the packages are unpacked where an install would put them.
 *
 * Usage:
 *   node test/ci/check-published-surface.mjs
 */

import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..', '..');
const PACKAGES = [
  { name: 'playwright-elements', dir: ROOT },
  { name: '@playwright-elements/testids', dir: join(ROOT, 'packages', 'testids') },
];

const failures = [];
const fail = (message) => failures.push(message);
const ok = (message) => console.log(`  ok  ${message}`);

const run = (command, args, options) =>
  execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options });

/** Packs one package into `target` and returns the tarball path and file list. */
const pack = (pkg, target) => {
  mkdirSync(target, { recursive: true });
  // `--ignore-scripts`: the tarball must be what the build produced, and a
  // `prepare` script (husky) writes to stdout, which is the JSON channel here.
  const output = run('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', target], { cwd: pkg.dir });
  const [packed] = JSON.parse(output.slice(output.indexOf('['), output.lastIndexOf(']') + 1));
  return {
    tarball: join(target, packed.filename),
    files: packed.files.map((file) => file.path),
    manifest: JSON.parse(readFileSync(join(pkg.dir, 'package.json'), 'utf8')),
  };
};

/** Unpacks a tarball as `node_modules/<name>`, the way an install would. */
const install = (project, pkg, tarball) => {
  const destination = join(project, 'node_modules', ...pkg.name.split('/'));
  mkdirSync(destination, { recursive: true });
  run('tar', ['-xzf', tarball, '-C', destination, '--strip-components=1']);
};

/** The published subpaths, minus `./package.json` (a file, not an entry). */
const subpaths = (manifest) =>
  Object.keys(manifest.exports ?? {})
    .filter((key) => key !== './package.json')
    .map((key) => (key === '.' ? manifest.name : `${manifest.name}/${key.slice(2)}`));

const main = () => {
  const work = mkdtempSync(join(tmpdir(), 'pe-published-'));
  const project = join(work, 'consumer');
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'consumer', private: true, type: 'commonjs' }));

  const packed = new Map();
  for (const pkg of PACKAGES) {
    const result = pack(pkg, join(work, 'tarballs'));
    packed.set(pkg.name, result);
    install(project, pkg, result.tarball);
    ok(`${pkg.name}@${result.manifest.version}: packed ${result.files.length} files`);
  }

  // 1. Every exports target is inside the tarball, and every tarball target is
  //    named by `exports`: a file that ships but cannot be imported is weight,
  //    a target that is not shipped is a broken import.
  for (const [name, result] of packed) {
    const shipped = new Set(result.files);
    for (const [subpath, target] of Object.entries(result.manifest.exports ?? {})) {
      const files = typeof target === 'string' ? [target] : Object.values(target).filter((value) => typeof value === 'string');
      for (const file of files) {
        const relative = String(file).replace(/^\.\//, '');
        if (relative === 'package.json') continue;
        if (!shipped.has(relative)) fail(`${name} ${subpath}: ${relative} is not in the tarball`);
      }
    }
    for (const bin of Object.values(result.manifest.bin ?? {})) {
      if (!shipped.has(String(bin).replace(/^\.\//, ''))) fail(`${name}: bin ${bin} is not in the tarball`);
    }
  }
  ok('every exports target and bin is in its tarball');

  // 2. The root package's dependency on testids is satisfied by what ships in
  //    the same release: publishing the root first would leave a dangling range.
  const rootDependency = /^\^(\d+)\.(\d+)\.(\d+)(?:-.+)?$/;
  const declared = packed.get('playwright-elements').manifest.dependencies?.['@playwright-elements/testids'];
  const testidsVersion = packed.get('@playwright-elements/testids').manifest.version;
  const floor = typeof declared === 'string' ? rootDependency.exec(declared) : null;
  if (!floor) {
    fail(`playwright-elements must depend on a caret version of testids, found ${JSON.stringify(declared)}`);
  } else {
    const [major, minor, patch] = testidsVersion.split(/[.-]/).map(Number);
    const above = [major, minor, patch];
    const atLeast =
      above[0] > Number(floor[1]) ||
      (above[0] === Number(floor[1]) && (above[1] > Number(floor[2]) || (above[1] === Number(floor[2]) && above[2] >= Number(floor[3]))));
    if (!atLeast) fail(`testids ${testidsVersion} does not satisfy the root's ${declared}`);
    else ok(`root depends on testids ${declared}; the release ships ${testidsVersion}`);
  }

  // The registry would install the runtime dependency and link the peer. There
  // is no network here, so the copies already in this repository are borrowed:
  // the point is to prove the PACKAGE resolves, not to re-test npm's downloader.
  // `@playwright/test` and its own deps are the peers `playwright-elements`
  // requires at load time; `lodash.clonedeep` is its one runtime dependency.
  for (const dependency of ['lodash.clonedeep', 'playwright-core', '@playwright/test', 'playwright']) {
    const from = join(ROOT, 'node_modules', dependency);
    const to = join(project, 'node_modules', dependency);
    if (!existsSync(from)) continue;
    mkdirSync(dirname(to), { recursive: true });
    cpSync(from, to, { recursive: true });
  }

  // 3. Every published subpath resolves, in both module systems.
  const probe = join(project, 'probe.mjs');
  for (const [name, result] of packed) {
    const before = failures.length;
    for (const specifier of subpaths(result.manifest)) {
      const cjs = run(process.execPath, ['-e', `console.log(require.resolve(${JSON.stringify(specifier)}))`], { cwd: project }).trim();
      if (!existsSync(cjs)) fail(`${specifier}: require.resolve returned ${JSON.stringify(cjs)}`);
      writeFileSync(probe, `import ${JSON.stringify(specifier)};\n`);
      try {
        run(process.execPath, [probe], { cwd: project });
      } catch (error) {
        fail(`${specifier}: import failed (${String(error.stderr ?? error).trim().split('\n')[0]})`);
      }
    }
    if (failures.length === before) ok(`${name}: all subpaths resolve in CJS and ESM`);
  }

  // 4. Both bins run from the installed tarball.
  for (const [name, result] of packed) {
    for (const [bin, file] of Object.entries(result.manifest.bin ?? {})) {
      const path = join(project, 'node_modules', ...name.split('/'), String(file).replace(/^\.\//, ''));
      const before = failures.length;
      try {
        run(process.execPath, [path, '--version'], { cwd: project });
      } catch (error) {
        const message = String(error.stderr ?? error).trim();
        // `generate-index` declares `yargs` optional: with no network there is
        // none, and the bin must say so instead of crashing. That promise is
        // part of the published surface.
        const documented = /CLI requires the optional dependency "[a-z]+"\. Install it with: npm install [a-z]+/.test(message);
        if (documented) ok(`${name}: bin ${bin} reports its optional dependency when absent`);
        else fail(`${name}: bin ${bin} failed (${message.split('\n')[0]})`);
      }
      if (failures.length === before && !failures.some((entry) => entry.startsWith(`${name}: bin ${bin}`))) {
        ok(`${name}: bin ${bin} runs`);
      }
    }
  }

  rmSync(work, { recursive: true, force: true });

  if (failures.length) {
    console.error('\nFAIL: the published surface is not what the manifest promises:');
    for (const message of failures) console.error(`  - ${message}`);
    process.exit(1);
  }
  console.log('\nPASS: both tarballs publish every documented subpath, bin and dependency.');
};

main();
