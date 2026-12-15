#!/usr/bin/env node
/**
 * The committed `package-lock.json` describes the committed manifests.
 *
 * `npm ci` installs from the lock and never writes it, and it only fails when
 * the lock cannot satisfy a manifest - a `version`, a workspace link or a peer
 * range that moved is not one of those cases. So the 2.0.0 release could bump
 * both manifests while the committed lock still said `1.21.0-rc1` and
 * `^2.0.0-rc1`, and every lane stayed green. The first contributor to run
 * `npm install` then regenerated five lines, and `ci:check-tree-clean` reported
 * the dirt against whoever touched the tree last.
 *
 * `bun.lock` has a guard of its own (the "Bun lockfile is frozen" step, which
 * runs `bun install --frozen-lockfile`). This is the npm half, and it is a
 * comparison instead of an install: the fields npm copies into the lock are
 * copied back out and compared, so the check needs no registry and no write.
 *
 * The whole manifest-shaped surface is compared, not the two fields that
 * drifted: the next drift is a `devDependencies` bump nobody expects either.
 *
 * Usage:
 *   node test/ci/check-lockfile-drift.mjs
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..', '..');

/** The manifest fields npm records in `packages.<key>`, in lockfileVersion 3. */
const RECORDED = [
  'name',
  'version',
  'license',
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
  'bin',
  'engines',
  'workspaces',
];

const failures = [];
const fail = (message) => failures.push(message);

const read = (path) => JSON.parse(readFileSync(path, 'utf8'));

/** `undefined` and an absent key are the same thing to a lockfile. */
const canonical = (value) => {
  if (value === undefined || value === null) return undefined;
  if (Array.isArray(value)) return [...value].sort();
  if (typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, value[key]]),
  );
};

/** `bin` is the one field npm rewrites rather than copies: it drops the `./`. */
const binPaths = (value) => {
  if (typeof value === 'string') return value.replace(/^\.\//, '');
  if (!value) return value;
  return Object.fromEntries(Object.entries(value).map(([name, path]) => [name, String(path).replace(/^\.\//, '')]));
};

const equal = (left, right) => JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));

const describe = (value) => (value === undefined ? 'absent' : JSON.stringify(canonical(value)));

/** Compares one manifest with the lock entry that is supposed to mirror it. */
const compare = (label, manifest, entry) => {
  if (!entry) {
    fail(`${label} has no entry in package-lock.json`);
    return;
  }
  for (const field of RECORDED) {
    const declared = field === 'bin' ? binPaths(manifest[field]) : manifest[field];
    const recorded = field === 'bin' ? binPaths(entry[field]) : entry[field];
    if (!equal(declared, recorded)) {
      fail(`${label}: ${field} is ${describe(recorded)} in package-lock.json, the manifest says ${describe(declared)}`);
    }
  }
};

/** Every workspace directory the root manifest declares, in lockfile spelling. */
const workspaces = () => {
  const { workspaces = [] } = read(join(ROOT, 'package.json'));
  return workspaces.flatMap((pattern) => {
    const base = pattern.replace(/\/\*$/, '');
    const dir = join(ROOT, base);
    if (!pattern.endsWith('/*')) return [{ key: base, dir }];
    if (!existsSync(dir) || !statSync(dir).isDirectory()) return [];
    return readdirSync(dir)
      .filter((name) => existsSync(join(dir, name, 'package.json')))
      .map((name) => ({ key: `${base}/${name}`, dir: join(dir, name) }));
  });
};

const root = read(join(ROOT, 'package.json'));
const lockPath = join(ROOT, 'package-lock.json');
if (!existsSync(lockPath)) {
  fail('package-lock.json is missing');
} else {
  const lock = read(lockPath);
  if (lock.lockfileVersion !== 3) fail(`package-lock.json is lockfileVersion ${lock.lockfileVersion}, this check understands 3`);
  // The two top-level fields npm keeps beside `packages`: the name and the
  // version of the tree the lock describes.
  if (lock.name !== root.name) fail(`package-lock.json: name is ${describe(lock.name)}, the manifest says ${describe(root.name)}`);
  if (lock.version !== root.version) fail(`package-lock.json: version is ${describe(lock.version)}, the manifest says ${describe(root.version)}`);
  compare('package.json', root, lock.packages?.['']);
  for (const workspace of workspaces()) {
    compare(`${workspace.key}/package.json`, read(join(workspace.dir, 'package.json')), lock.packages?.[workspace.key]);
  }
}

if (failures.length > 0) {
  console.error('FAIL: package-lock.json does not describe the manifests:');
  for (const message of failures) console.error(`  - ${message}`);
  console.error('');
  console.error('Regenerate it and commit the result together with the manifests:');
  console.error('  npm install --package-lock-only');
  process.exit(1);
}

console.log('PASS: package-lock.json describes the manifests.');
