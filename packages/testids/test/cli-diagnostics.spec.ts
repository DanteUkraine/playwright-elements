/**
 * Diagnostic contract of `generate-registry`: every code the tool can emit has
 * a test here that produces it and asserts the exit code, the code and the
 * source coordinates. A code without a test is a documented gap in
 * `quality-baseline.json`, not an accepted behaviour.
 */

import { test, expect } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { makeFixture, BASIC_TESTIDS, type Fixture } from './cli-fixture';

const PKG_ROOT = resolve(__dirname, '..');

const fixtures: Fixture[] = [];
function fixture(files: Record<string, string> = {}): Fixture {
  const f = makeFixture(files);
  fixtures.push(f);
  return f;
}
const doomed: string[] = [];

test.afterEach(() => {
  for (const f of fixtures.splice(0)) f.cleanup();
  for (const dir of doomed.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const codesOf = (diagnostics: readonly { code: string }[]): string[] => diagnostics.map((d) => d.code);

test.describe('generate-registry: argument diagnostics (exit 2, no artifact)', () => {
  test('ARGUMENTS: a non data-* attribute name is rejected before any work', () => {
    const f = fixture({ 'src/a.testids.ts': BASIC_TESTIDS });
    const result = f.runJson('generate', '--attribute', 'Test-Id');
    expect(result.status).toBe(2);
    expect(codesOf(result.diagnostics)).toEqual(['ARGUMENTS']);
    expect(result.diagnostics[0].message).toContain('data-*');
    expect(f.exists('src/testIds/registry.generated.ts')).toBe(false);
  });

  test('ARGUMENTS: migrate without --from names the required flag', () => {
    const f = fixture({ 'src/a.testids.ts': BASIC_TESTIDS });
    const result = f.runJson('migrate');
    expect(result.status).toBe(2);
    expect(codesOf(result.diagnostics)).toEqual(['ARGUMENTS']);
    expect(result.diagnostics[0].message).toContain('--from');
  });

  test('TSCONFIG: a missing project file is reported with the path it looked for', () => {
    const f = fixture({ 'src/a.testids.ts': BASIC_TESTIDS });
    const result = f.runJson('generate', '--project', 'nope.json');
    expect(result.status).toBe(2);
    expect(codesOf(result.diagnostics)).toEqual(['TSCONFIG']);
    expect(result.diagnostics[0].message).toContain('tsconfig not found');
    expect(result.diagnostics[0].location).toContain('nope.json');
  });

  test('NO_SOURCES: a project with nothing to scan says so instead of writing an empty registry', () => {
    // Only a test file: the fallback scan skips tests, so the project has no sources.
    const f = makeFixture({ 'src/a.test.ts': 'export const nothing = 1;\n' }, { tsconfig: false });
    fixtures.push(f);
    const result = f.runJson('generate');
    expect(result.status).toBe(2);
    expect(codesOf(result.diagnostics)).toEqual(['NO_SOURCES']);
    expect(f.exists('src/testIds/registry.generated.ts')).toBe(false);
  });

  test('SYNTAX: a parse error stops the run with file:line:col of the broken source', () => {
    const f = fixture({ 'src/a.testids.ts': 'export const hero = defineTestId(\n' });
    const result = f.runJson('generate');
    expect(result.status).toBe(2);
    expect(codesOf(result.diagnostics)).toContain('SYNTAX');
    expect(result.diagnostics[0].location).toMatch(/a\.testids\.ts:\d+:\d+/);
    expect(f.exists('src/testIds/registry.generated.ts')).toBe(false);
  });

  test('TYPESCRIPT_MISSING: the compiler is an optional peer, and its absence is actionable', () => {
    // The CLI resolves `typescript` from its own module path, so the only way
    // to exercise the missing-peer branch is a copy of the built package whose
    // ancestors carry no node_modules.
    const f = fixture({ 'src/a.testids.ts': BASIC_TESTIDS });
    const copy = mkdtempSync(join(tmpdir(), 'pe-testids-nodeps-'));
    doomed.push(copy);
    cpSync(join(PKG_ROOT, 'lib'), join(copy, 'lib'), { recursive: true });
    cpSync(join(PKG_ROOT, 'package.json'), join(copy, 'package.json'));
    const result = spawnSync(process.execPath, [join(copy, 'lib/cli/generate-registry.js'), 'generate', '--format', 'json'], {
      cwd: f.cwd,
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(result.status).toBe(2);
    const diagnostics = JSON.parse(result.stderr) as { code: string; message: string }[];
    expect(diagnostics.map((d) => d.code)).toEqual(['TYPESCRIPT_MISSING']);
    expect(diagnostics[0].message).toContain('npm install -D typescript');
  });
});

test.describe('generate-registry: declaration diagnostics (exit 2)', () => {
  test('DECLARATION_TYPE: an unknown option value is reported at the declaration', () => {
    const f = fixture({
      'src/a.testids.ts': `import { defineTestId } from '@playwright-elements/testids'
export const hero = defineTestId('app.hero', { type: 'nope' })
`,
    });
    const result = f.runJson('generate');
    expect(result.status).toBe(2);
    expect(codesOf(result.diagnostics)).toContain('DECLARATION_TYPE');
    expect(result.diagnostics[0].location).toMatch(/a\.testids\.ts:\d+:\d+/);
    expect(result.diagnostics[0].message).toContain('factory');
  });

  test('DECLARATION_SCOPE: a malformed scope marker is rejected with the field grammar', () => {
    const f = fixture({
      'src/a.testids.ts': `import { defineTestId } from '@playwright-elements/testids'
import { defineTestIdScope } from '@playwright-elements/testids/registry'
export const hero = defineTestId('app.hero')
export const heroLocation = defineTestIdScope({ name: 'not a name', parent: 'app.hero', target: 'app.hero' })
`,
    });
    const result = f.runJson('generate');
    expect(result.status).toBe(2);
    expect(codesOf(result.diagnostics)).toContain('DECLARATION_SCOPE');
    expect(result.diagnostics[0].message).toContain('exact');
  });

  test('DUPLICATE_OPTION: the same option twice fails instead of silently winning', () => {
    const f = fixture({
      'src/a.testids.ts': `import { defineTestId } from '@playwright-elements/testids'
export const hero = defineTestId('app.hero', { type: 'factory', type: 'bare' })
`,
    });
    const result = f.runJson('generate');
    expect(result.status).toBe(2);
    expect(codesOf(result.diagnostics)).toContain('DUPLICATE_OPTION');
    expect(result.diagnostics[0].related, 'the first occurrence is the related location').toBeDefined();
  });

  test('DUPLICATE_VALUE: two statics with one value report both declarations', () => {
    const f = fixture({
      'src/a.testids.ts': `import { defineTestId } from '@playwright-elements/testids'
export const one = defineTestId('app.one', { value: 'shared-marker' })
export const two = defineTestId('app.two', { value: 'shared-marker' })
`,
    });
    const result = f.runJson('generate');
    expect(result.status).toBe(2);
    expect(codesOf(result.diagnostics)).toContain('DUPLICATE_VALUE');
    expect(result.diagnostics[0].message).toContain('shared-marker');
    expect(result.diagnostics[0].related).toBeDefined();
  });

  test('INVALID_ALIAS: an alias without a real selector overlap is not a permission', () => {
    const f = fixture({
      'src/a.testids.ts': `import { defineTestId } from '@playwright-elements/testids'
export const row = defineTestId('shop.row', { type: 'factory', aliases: [{ target: 'shop.other', reason: 'legacy' }] })
export const other = defineTestId('shop.other', { value: 'unrelated-value' })
`,
    });
    const result = f.runJson('generate');
    expect(result.status).toBe(2);
    expect(codesOf(result.diagnostics)).toContain('INVALID_ALIAS');
    expect(result.diagnostics[0].message).toContain('shop.other');
  });

  test('MIGRATE_ALIAS: an aliasPrefixes entry with no target keeps the migration incomplete', () => {
    const f = fixture({
      'src/a.testids.ts': BASIC_TESTIDS,
      'legacy.ts': `import { factory } from '@playwright-elements/testids'
export const ids = {
  row: factory('market-row', { aliasPrefixes: ['never-declared'] }),
  rowX: factory('market-row-x'),
} as const
`,
    });
    const result = f.runJson('migrate', '--from', 'legacy.ts');
    expect(result.status).toBe(2);
    expect(codesOf(result.diagnostics)).toContain('MIGRATE_ALIAS');
    expect(result.diagnostics[0].message).toContain('never-declared');
  });
});
