import { test, expect } from '@playwright/test';
import { makeFixture, BASIC_TESTIDS, type Fixture } from './cli-fixture';

const fixtures: Fixture[] = [];
function fixture(files: Record<string, string> = {}): Fixture {
  const f = makeFixture(files);
  fixtures.push(f);
  return f;
}

test.afterEach(() => {
  for (const f of fixtures.splice(0)) f.cleanup();
});

const LEGACY = `import { ns as withKind, sid as build } from '@playwright-elements/testids'
import * as pe from '@playwright-elements/testids/builder'
const label = withKind<'weather.label'>()
export const ids = {
  // keep this note
  label: label('weather', 'label'),
  another: label('weather', 'another'),
  legacyKey: build<string>('old-key'),
  stringKind: build<'string'>('literal-string-kind'),
  raw: pe.bareFactory<'known.raw'>(),
  row: pe.factory<'market.row'>('market-row', { aliasPrefixes: ['market-row-x'] }),
  rowX: pe.factory<'market.rowX'>('market-row-x'),
} as const
`;

test.describe('generate-registry: migrate', () => {
  test('migrates legacy registry without executing it: kinds, sharedKind, notes, aliases, generics', () => {
    const f = fixture({ 'src/a.testids.ts': BASIC_TESTIDS, 'legacy.ts': LEGACY + '\nthrow new Error("do not execute")\n' });
    // Put the throw OUTSIDE reachable module graph: migrate parses with noResolve and never imports it.
    const result = f.run('migrate', '--from', 'legacy.ts');
    expect(result).toMatchObject({ status: 0, stderr: '' });
    const parsed = JSON.parse(result.stdout);
    expect(parsed.incomplete).toBeUndefined();
    expect(parsed.entries).toEqual([
      { path: ['label'], type: 'static', value: 'weather-label', kind: 'weather.label', note: 'keep this note', sharedKind: true },
      { path: ['another'], type: 'static', value: 'weather-another', kind: 'weather.label', sharedKind: true },
      { path: ['legacyKey'], type: 'static', value: 'old-key', kindMode: 'generic' },
      { path: ['stringKind'], type: 'static', value: 'literal-string-kind', kind: 'string' },
      { path: ['raw'], type: 'bare', kind: 'known.raw' },
      { path: ['row'], type: 'factory', prefix: 'market-row', kind: 'market.row', aliases: [{ target: ['rowX'], reason: 'Preserved from aliasPrefixes in the previous registry.' }] },
      { path: ['rowX'], type: 'factory', prefix: 'market-row-x', kind: 'market.rowX' },
    ]);
  });

  test('migrated literals keep sid semantics: empty parts drop, an empty first part is unsupported', () => {
    const f = fixture({
      'src/a.testids.ts': BASIC_TESTIDS,
      'legacy.ts': `import { sid } from '@playwright-elements/testids'
export const ids = {
  label: sid('market', '', 'label'),
  sparse: sid('a', '', '', 'b'),
} as const
`,
    });
    const result = f.run('migrate', '--from', 'legacy.ts');
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout).entries).toEqual([
      // sid() filters empty parts: 'market-label', not 'market--label'.
      { path: ['label'], type: 'static', value: 'market-label' },
      { path: ['sparse'], type: 'static', value: 'a-b' },
    ]);
    // sid('') throws at runtime, so a migration must not invent a value for it.
    f.write('legacy.ts', `import { sid } from '@playwright-elements/testids'
export const ids = { broken: sid('', 'label') } as const
`);
    const invalid = f.run('migrate', '--from', 'legacy.ts');
    expect(invalid.status).toBe(2);
    expect(invalid.stderr).toContain('[MIGRATE_UNSUPPORTED]');
    expect(JSON.parse(invalid.stdout).incomplete).toBe(true);
  });

  test('a comment above a factory keeps its aliasPrefixes', () => {
    const f = fixture({
      'src/a.testids.ts': BASIC_TESTIDS,
      'legacy.ts': `import { factory, sid } from '@playwright-elements/testids'
export const ids = {
  // The overlap is intentional
  row: factory('market-row', { aliasPrefixes: ['market-row-x'] }),
  rowX: factory('market-row-x'),
  label: sid('market', '', 'label'),
} as const
`,
    });
    const result = f.run('migrate', '--from', 'legacy.ts');
    expect(result).toMatchObject({ status: 0, stderr: '' });
    const parsed = JSON.parse(result.stdout);
    expect(parsed.incomplete).toBeUndefined();
    expect(parsed.entries).toEqual([
      {
        path: ['row'],
        type: 'factory',
        prefix: 'market-row',
        note: 'The overlap is intentional',
        aliases: [{ target: ['rowX'], reason: 'Preserved from aliasPrefixes in the previous registry.' }],
      },
      { path: ['rowX'], type: 'factory', prefix: 'market-row-x' },
      { path: ['label'], type: 'static', value: 'market-label' },
    ]);
  });

  test('multi-argument sid joins with hyphens; unsafeId string becomes a noted static', () => {
    const f = fixture({
      'src/a.testids.ts': BASIC_TESTIDS,
      'legacy.ts': `import { sid, unsafeId } from '@playwright-elements/testids'
export const ids = {
  joined: sid('user', 'profile', 'link'),
  external: unsafeId('third-party-id'),
} as const
`,
    });
    const result = f.run('migrate', '--from', 'legacy.ts');
    expect(result.status).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.entries).toEqual([
      { path: ['joined'], type: 'static', value: 'user-profile-link' },
      { path: ['external'], type: 'static', value: 'third-party-id', note: 'Migrated from unsafeId; value is owned outside this registry.' },
    ]);
  });

  test('unsupported expressions mark the result incomplete and exit 2; source untouched', () => {
    const f = fixture({
      'src/a.testids.ts': BASIC_TESTIDS,
      'legacy.ts': `import { sid } from '@playwright-elements/testids'
const prefix = 'dyn'
export const ids = { ...sid(prefix), computed: sid('a', 'b') } as const
`,
    });
    const result = f.run('migrate', '--from', 'legacy.ts');
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('[MIGRATE_UNSUPPORTED]');
    const parsed = JSON.parse(result.stdout);
    expect(parsed.incomplete).toBe(true);
    expect(parsed.entries).toEqual([{ path: ['computed'], type: 'static', value: 'a-b' }]);
    expect(f.read('legacy.ts')).toContain('dyn');
  });

  test('syntax errors exit 2 with MIGRATE_SYNTAX and empty stdout', () => {
    const f = fixture({ 'src/a.testids.ts': BASIC_TESTIDS, 'legacy.ts': 'export const ids = { invalid: ' });
    const result = f.run('migrate', '--from', 'legacy.ts');
    expect(result.status).toBe(2);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('[MIGRATE_SYNTAX]');
  });

  test('migrate requires --from', () => {
    const f = fixture({ 'src/a.testids.ts': BASIC_TESTIDS });
    const result = f.run('migrate');
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('--from');
  });

  test('migrate parses only the --from file: unrelated broken sources and an empty project do not block it', () => {
    const f = fixture({
      'src/a.testids.ts': BASIC_TESTIDS,
      'src/broken.ts': 'const x = ;',
      'legacy.ts': `import { sid } from '@playwright-elements/testids'\nexport const ids = { label: sid('market', 'label') } as const\n`,
    });
    const result = f.run('migrate', '--from', 'legacy.ts');
    expect(result).toMatchObject({ status: 0, stderr: '' });
    expect(JSON.parse(result.stdout).entries).toEqual([{ path: ['label'], type: 'static', value: 'market-label' }]);
    // Same with no scannable sources at all: the root tsconfig includes an
    // empty src/, which is a project-file problem for generate but must not
    // block migrate.
    const g = makeFixture({ 'legacy.ts': `import { sid } from '@playwright-elements/testids'\nexport const ids = { label: sid('a', 'b') } as const\n` });
    fixtures.push(g);
    const empty = g.run('migrate', '--from', 'legacy.ts');
    expect(empty.status, `stderr: ${empty.stderr}`).toBe(0);
  });

  test('sid with a numeric first part migrates like the runtime: sid(0, "name") -> 0-name', () => {
    const f = fixture({
      'src/a.testids.ts': BASIC_TESTIDS,
      'legacy.ts': `import { sid } from '@playwright-elements/testids'\nexport const ids = { num: sid(0, 'name') } as const\n`,
    });
    const result = f.run('migrate', '--from', 'legacy.ts');
    expect(result).toMatchObject({ status: 0, stderr: '' });
    expect(JSON.parse(result.stdout).entries).toEqual([{ path: ['num'], type: 'static', value: '0-name' }]);
  });

  test('whitespace-only values and prefixes are incomplete with exit 2, exactly like generate rejects them', () => {
    const f = fixture({
      'src/a.testids.ts': BASIC_TESTIDS,
      'legacy.ts': `import { factory, unsafeId } from '@playwright-elements/testids'\nexport const ids = { blank: unsafeId('   '), spacer: factory('   ') } as const\n`,
    });
    const result = f.runJson('migrate', '--from', 'legacy.ts');
    expect(result.status).toBe(2);
    expect(JSON.parse(result.stdout).incomplete).toBe(true);
    expect(result.diagnostics.filter((d) => d.code === 'MIGRATE_UNSUPPORTED')).toHaveLength(2);
    for (const d of result.diagnostics) {
      expect(d.location).toMatch(/^legacy\.ts:\d+:\d+$/);
      expect(d.message).toContain('whitespace-only');
    }
    // The equivalent declarations fail generate the same way.
    const g = fixture({
      'src/a.testids.ts': `import { defineTestId } from '@playwright-elements/testids'\nexport const blank = defineTestId('app.blank', { value: '   ' })\nexport const spacer = defineTestId('app.spacer', { type: 'factory', prefix: '   ' })\n`,
    });
    const gen = g.runJson('generate');
    expect(gen.status).toBe(2);
    expect(gen.diagnostics.filter((d) => d.code === 'DECLARATION_TYPE')).toHaveLength(2);
  });

  test('a legacy shape generate would reject is diagnosed, not shipped as a clean result', () => {
    const f = fixture({
      'src/a.testids.ts': BASIC_TESTIDS,
      'legacy.ts': `import { factory, unsafeId } from '@playwright-elements/testids'\nexport const ids = { card: factory('card-'), empty: factory(''), ext: unsafeId('') } as const\n`,
    });
    const result = f.run('migrate', '--from', 'legacy.ts');
    expect(result.status).toBe(2);
    expect(JSON.parse(result.stdout).incomplete).toBe(true);
    // Every rejected shape names its location and says generate would refuse it.
    for (const fragment of ['factory prefix "card-"', 'factory prefix ""', 'static value ""']) {
      expect(result.stderr).toContain(fragment);
    }
    expect(result.stderr).toContain('[MIGRATE_UNSUPPORTED]');
    expect(result.stderr).not.toContain('[IO]');
    // The equivalent defineTestId declarations are rejected by generate with exit 2.
    const g = fixture({
      'src/a.testids.ts': `import { defineTestId } from '@playwright-elements/testids'\nexport const card = defineTestId('card.shell', { type: 'factory', prefix: 'card-' })\n`,
    });
    expect(g.run('generate').status).toBe(2);
  });
});
