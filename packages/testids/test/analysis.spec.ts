/**
 * The shared adapter glue (`src/vite/analysis.ts`), as units.
 *
 * Every bundler adapter (webpack, rsbuild, next, esbuild, nuxt's webpack
 * path) used to carry its own copy of the lane precedence, the
 * registry-import refusal and the analysis cache; this module holds them
 * once, and these tests pin the behavior the adapters rely on. Like the
 * other `vite/` unit specs, the import is the source module.
 */

import { test, expect } from '@playwright/test';
import { cpSync, mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadTypescript, type Ts } from '../src/cli/tsload';
import { pathKey } from '../src/vite/paths';
import {
  analysisCacheKey,
  cachedAnalysis,
  DECLARATION_PATH,
  DEFAULT_REGISTRY,
  FLAG_MODULE_PATH,
  importsRegistry,
  macroBuildFailed,
  MODULE_TEST,
  NODE_MODULES_PATH,
  parseForwardOrThrow,
  resolveRegistryPath,
  resolveStripLane,
} from '../src/vite/analysis';

const FIXTURE = resolve(__dirname, 'fixtures/no-framework');

const dirs: string[] = [];

test.afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  delete process.env.PE_TESTIDS;
});

const fixtureDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-analysis-'));
  dirs.push(dir);
  cpSync(FIXTURE, dir, { recursive: true });
  return dir;
};

// ---------------------------------------------------------------------------
// Lane precedence: option, then PE_TESTIDS, then the bundler's fallback
// ---------------------------------------------------------------------------

test.describe('resolveStripLane', () => {
  test('the lane option wins over PE_TESTIDS in both directions', () => {
    process.env.PE_TESTIDS = 'on';
    expect(resolveStripLane('strip', false)).toBe(true);
    process.env.PE_TESTIDS = 'off';
    expect(resolveStripLane('keep', true)).toBe(false);
  });

  test('PE_TESTIDS=off strips and =on keeps, whatever the fallback says', () => {
    process.env.PE_TESTIDS = 'off';
    expect(resolveStripLane(undefined, false)).toBe(true);
    process.env.PE_TESTIDS = 'on';
    expect(resolveStripLane(undefined, true)).toBe(false);
  });

  test('any other PE_TESTIDS value is not a lane; the fallback decides', () => {
    process.env.PE_TESTIDS = '1';
    expect(resolveStripLane(undefined, true)).toBe(true);
    expect(resolveStripLane(undefined, false)).toBe(false);
    process.env.PE_TESTIDS = 'yes';
    expect(resolveStripLane(undefined, false)).toBe(false);
  });

  test('with neither option nor env, the bundler signal decides', () => {
    expect(resolveStripLane(undefined, true)).toBe(true);
    expect(resolveStripLane(undefined, false)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Registry path and module-path tests
// ---------------------------------------------------------------------------

test('resolveRegistryPath defaults to the generated module under the root, keyed by pathKey', () => {
  const dir = fixtureDir();
  expect(resolveRegistryPath(dir)).toBe(resolveRegistryPath(dir, DEFAULT_REGISTRY));
  // Expectations go through pathKey too: on Windows the real path can be
  // spelled with another drive case or 8.3 names, and comparing against a
  // join() spelling is exactly how a lane spec went red on windows-latest.
  expect(resolveRegistryPath(dir)).toBe(pathKey(join(dir, DEFAULT_REGISTRY)));
  expect(resolveRegistryPath(dir, 'src/gen/ids.ts')).toBe(pathKey(join(dir, 'src/gen/ids.ts')));
});

test('the module-path tests agree with each other on every spelling', () => {
  expect(MODULE_TEST.test('view.tsx')).toBe(true);
  expect(MODULE_TEST.test('view.mjs')).toBe(true);
  expect(MODULE_TEST.test('view.cjs')).toBe(true);
  expect(MODULE_TEST.test('styles.css')).toBe(false);
  expect(NODE_MODULES_PATH.test('/proj/node_modules/pkg/index.js')).toBe(true);
  expect(NODE_MODULES_PATH.test('C:\\proj\\node_modules\\pkg\\index.js')).toBe(true);
  expect(NODE_MODULES_PATH.test('/proj/src/view.ts')).toBe(false);
  expect(FLAG_MODULE_PATH.test('/proj/node_modules/@playwright-elements/testids/lib/flag.js')).toBe(true);
  expect(FLAG_MODULE_PATH.test('/proj/src/flag.js')).toBe(false);
  expect(DECLARATION_PATH.test('/proj/src/types.d.ts')).toBe(true);
  expect(DECLARATION_PATH.test('/proj/src/view.ts')).toBe(false);
});

// ---------------------------------------------------------------------------
// forward parsing and the failure error
// ---------------------------------------------------------------------------

test('parseForwardOrThrow returns the entries and throws on a malformed one', () => {
  expect(parseForwardOrThrow([])).toEqual([]);
  const entries = parseForwardOrThrow(['./src/ui/NavLink#NavLink']);
  expect(entries).toHaveLength(1);
  expect(() => parseForwardOrThrow(['./src/link'])).toThrow(/must name a module and one of its exports/);
});

test('macroBuildFailed formats one indented file:line:col block', () => {
  const error = macroBuildFailed([{ code: 'DUPLICATE_PATH', location: '/proj/src/a.ts:3:5', message: 'declared twice' }]);
  expect(error.message).toContain('[playwright-elements/testids] macro build failed:');
  expect(error.message).toContain('/proj/src/a.ts:3:5');
  expect(error.message).toContain('DUPLICATE_PATH');
  expect(error.message).toContain('declared twice');
});

// ---------------------------------------------------------------------------
// The registry-import refusal
// ---------------------------------------------------------------------------

test.describe('importsRegistry', () => {
  const parse = async (ts: Ts, file: string, code: string) =>
    ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

  test('a relative import of the generated registry is refused, with or without the .ts extension', async () => {
    const ts: Ts = await loadTypescript();
    const dir = fixtureDir();
    const registry = pathKey(join(dir, 'src/testIds/registry.generated.ts'));
    const file = pathKey(join(dir, 'src/reads.ts'));
    for (const specifier of ['./testIds/registry.generated', './testIds/registry.generated.ts']) {
      const sourceFile = await parse(ts, file, `import { ids } from '${specifier}';\nexport const read = ids;\n`);
      const hit = importsRegistry(ts, sourceFile, file, registry);
      expect(hit?.code).toBe('MACRO_REGISTRY_IMPORT');
      expect(hit?.location).toBe(`${file}:1:1`);
    }
  });

  test('a registry with a .tsx name is refused through the extension the specifier omits', async () => {
    const ts: Ts = await loadTypescript();
    const dir = fixtureDir();
    const registry = pathKey(join(dir, 'src/gen/ids.tsx'));
    const file = pathKey(join(dir, 'src/reads.ts'));
    const sourceFile = await parse(ts, file, "import { ids } from './gen/ids';\nexport const read = ids;\n");
    expect(importsRegistry(ts, sourceFile, file, registry)?.code).toBe('MACRO_REGISTRY_IMPORT');
  });

  test('a package import, a relative import of another module, and a non-literal specifier pass', async () => {
    const ts: Ts = await loadTypescript();
    const dir = fixtureDir();
    const registry = pathKey(join(dir, 'src/testIds/registry.generated.ts'));
    const file = pathKey(join(dir, 'src/other.ts'));
    const code = [
      "import { stampId } from '@playwright-elements/testids/stamp';",
      "import { helper } from './helper';",
      'import tmpl from `./testIds/registry.generated`;',
      'export const x = [stampId, helper, tmpl];',
    ].join('\n');
    expect(importsRegistry(ts, await parse(ts, file, code), file, registry)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// The analysis cache
// ---------------------------------------------------------------------------

test('analysisCacheKey separates roots, registries, lanes and forward lists', () => {
  const base = analysisCacheKey('/r', '/r/reg.ts', true, ['a#B']);
  expect(base).not.toBe(analysisCacheKey('/r', '/r/reg.ts', false, ['a#B']));
  expect(base).not.toBe(analysisCacheKey('/r', '/r/other.ts', true, ['a#B']));
  expect(base).not.toBe(analysisCacheKey('/other', '/r/reg.ts', true, ['a#B']));
  expect(base).not.toBe(analysisCacheKey('/r', '/r/reg.ts', true, ['a#B', 'c#D']));
  expect(base).toBe(analysisCacheKey('/r', '/r/reg.ts', true, ['a#B']));
});

test('cachedAnalysis analyses a project once and reuses the result for the same key', async () => {
  const dir = fixtureDir();
  const registry = resolveRegistryPath(dir);
  const first = await cachedAnalysis(dir, registry, true, []);
  expect(first.modules.size).toBeGreaterThan(0);
  expect(first.strip).toBe(true);
  // The root is stored as the caller passed it; the adapters pass a pathKey.
  expect(first.root).toBe(dir);
  expect(first.registry).toBe(registry);
  const second = await cachedAnalysis(dir, registry, true, []);
  expect(second).toBe(first);
  // A different lane is a different key: re-analysed, not reused.
  const other = await cachedAnalysis(dir, registry, false, []);
  expect(other).not.toBe(first);
  expect(other.strip).toBe(false);
});

test('cachedAnalysis caches the failure too: the same error comes back without re-running', async () => {
  const dir = fixtureDir();
  const registry = resolveRegistryPath(dir);
  const attempt = () => cachedAnalysis(dir, registry, true, ['./src/link']);
  await expect(attempt()).rejects.toThrow(/must name a module and one of its exports/);
  const first = await attempt().catch((error: Error) => error);
  const second = await attempt().catch((error: Error) => error);
  expect(second).toBe(first);
});

test('cachedAnalysis fails a project with diagnostics and caches that failure', async () => {
  const dir = fixtureDir();
  const registry = resolveRegistryPath(dir);
  // A second declaration of the path the fixture's view.tsx already declares.
  writeFileSync(
    join(dir, 'src', 'second.tsx'),
    "import { h } from './h';\n\nexport const second = () => <footer {...testIdProps('board.header')}>x</footer>;\n",
  );
  mkdirSync(join(dir, 'src'), { recursive: true });
  const attempt = () => cachedAnalysis(dir, registry, true, []);
  await expect(attempt()).rejects.toThrow(/DUPLICATE_PATH/);
  const first = await attempt().catch((error: Error) => error);
  const second = await attempt().catch((error: Error) => error);
  expect(second).toBe(first);
  expect((first as Error).message).toContain('macro build failed');
});
