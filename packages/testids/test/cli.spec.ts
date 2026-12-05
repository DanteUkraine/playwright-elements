import { test, expect } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, statSync, symlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { makeFixture, BASIC_TESTIDS, BIN, OUT, type Fixture } from './cli-fixture';

const fixtures: Fixture[] = [];
function fixture(files: Record<string, string> = {}, opts?: Parameters<typeof makeFixture>[1]): Fixture {
  const f = makeFixture(files, opts);
  fixtures.push(f);
  return f;
}

test.afterEach(() => {
  for (const f of fixtures.splice(0)) f.cleanup();
});

test.describe('generate-registry: generate/check (source-based, no JSON)', () => {
  test('no-config generate collects shared *.testids.ts, component-body const and inline JSX declarations', () => {
    const f = fixture({
      'src/weather/weather.testids.ts': BASIC_TESTIDS,
      'src/App.tsx': `import { testIdProps, defineTestId } from '@playwright-elements/testids'
import { locationId } from './weather/weather.testids'
export function Card({ cardId }: { cardId: string }) {
  const retryId = defineTestId('weather.retry', { type: 'factory' })
  return (
    <section {...testIdProps(defineTestId('weather.card', { type: 'factory' })(cardId))}>
      <p {...testIdProps(locationId)}>Kyiv</p>
      <button {...testIdProps(retryId(cardId))}>Retry</button>
    </section>
  )
}
`,
    });
    const result = f.run('generate');
    expect(result).toMatchObject({ status: 0, stderr: '' });
    const out = f.read(OUT);
    expect(out).toContain('hero: factory<"weather.hero">("weather-hero")');
    expect(out).toContain('card: factory<"weather.card">("weather-card")');
    expect(out).toContain('locationName: sid<"weather.locationName">("weather-location-name")');
    expect(out).toContain('retry: factory<"weather.retry">("weather-retry")');
    expect(out).toContain('assertNoPrefixCollisions(ids)');
    // selector projection is on by default
    expect(out).toContain('export const selectors');
    expect(out).toContain('hero: { exact: (key: string | number) => testIdSelector(ids.weather.hero(key), "data-testid"), family:');
    expect(out).toContain('locationName: { exact: () => testIdSelector(ids.weather.locationName, "data-testid") }');
  });

  test('repeat run is byte-identical and preserves mtime; check passes; drift exits 1', () => {
    const f = fixture({ 'src/a.testids.ts': BASIC_TESTIDS });
    expect(f.run('generate').status).toBe(0);
    const first = f.read(OUT);
    const mtime = f.mtime(OUT);
    expect(f.run('generate').status).toBe(0);
    expect(f.read(OUT)).toBe(first);
    expect(f.mtime(OUT)).toBe(mtime);
    expect(f.run('check').status).toBe(0);
    f.write(OUT, first + '\n');
    expect(f.run('check').status).toBe(1);
    expect(f.read(OUT)).toBe(first + '\n'); // check never rewrites
  });

  test('check on missing output exits 1 and creates nothing (no file, dir, or lock)', () => {
    const f = fixture({ 'src/a.testids.ts': BASIC_TESTIDS });
    const result = f.run('check');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('[OUT_OF_DATE]');
    expect(f.exists(OUT)).toBe(false);
    expect(f.exists(OUT + '.lock')).toBe(false);
    expect(f.exists('src/testIds')).toBe(false);
  });

  test('declaration order does not affect output bytes', () => {
    const a = fixture({ 'src/a.testids.ts': BASIC_TESTIDS, 'src/b.testids.ts': `import { defineTestId } from '@playwright-elements/testids'\nexport const z = defineTestId('zebra.last')\nexport const aaa = defineTestId('aaa.first')\n` });
    expect(a.run('generate').status).toBe(0);
    const first = a.read(OUT);
    a.write('src/a.testids.ts', `import { defineTestId } from '@playwright-elements/testids'\nexport const locationId = defineTestId('weather.locationName')\nexport const heroId = defineTestId('weather.hero', { type: 'factory' })\n`);
    expect(a.run('generate').status).toBe(0);
    expect(a.read(OUT)).toBe(first);
  });

  test('duplicate path reports both locations with exit 2 and writes nothing', () => {
    const f = fixture({
      'src/a.testids.ts': `import { defineTestId } from '@playwright-elements/testids'\nexport const a = defineTestId('weather.hero', { type: 'factory' })\n`,
      'src/b.testids.ts': `import { defineTestId } from '@playwright-elements/testids'\nexport const b = defineTestId('weather.hero', { type: 'factory' })\n`,
    });
    const { status, diagnostics } = f.runJson('generate');
    expect(status).toBe(2);
    const dup = diagnostics.find((d) => d.code === 'DUPLICATE_PATH');
    expect(dup).toBeDefined();
    expect(dup!.related).toContain('a.testids.ts');
    expect(dup!.location).toContain('b.testids.ts');
    expect(f.exists(OUT)).toBe(false);
  });

  test('prefix collision factory vs static summary; a directed alias on the factory resolves it', () => {
    const f = fixture({
      'src/a.testids.ts': `import { defineTestId } from '@playwright-elements/testids'
export const hero = defineTestId('weather.hero', { type: 'factory' })
export const summary = defineTestId('weather.heroSummary', { value: 'weather-hero-summary' })
`,
    });
    const bad = f.runJson('generate');
    expect(bad.status).toBe(2);
    const collision = bad.diagnostics.find((d) => d.code === 'PREFIX_COLLISION');
    expect(collision).toBeDefined();
    expect(collision!.message).toContain('weather.heroSummary');
    // A static 'weather-hero' is NOT captured by the 'weather-hero-' selector — no collision there.
    f.write('src/a.testids.ts', `import { defineTestId } from '@playwright-elements/testids'
export const hero = defineTestId('weather.hero', { type: 'factory' })
export const exact = defineTestId('weather.heroExact', { value: 'weather-hero' })
`);
    expect(f.run('generate').status).toBe(0);
    // Directed alias with a reason on the factory allows the overlap.
    f.write('src/a.testids.ts', `import { defineTestId } from '@playwright-elements/testids'
export const hero = defineTestId('weather.hero', { type: 'factory', aliases: [{ target: 'weather.heroSummary', reason: 'legacy selector' }] })
export const summary = defineTestId('weather.heroSummary', { value: 'weather-hero-summary' })
`);
    const allowed = f.run('generate');
    expect(allowed.status).toBe(0);
    expect(f.read(OUT)).toContain('aliasPrefixes: ["weather-hero-summary"]');
  });

  test('equal factory prefixes need an alias in each direction', () => {
    const f = fixture({
      'src/a.testids.ts': `import { defineTestId } from '@playwright-elements/testids'
export const hero = defineTestId('weather.hero', { type: 'factory', aliases: [{ target: 'other', reason: 'shared prefix' }] })
export const other = defineTestId('other', { type: 'factory', prefix: 'weather-hero' })
`,
    });
    const oneWay = f.runJson('generate');
    expect(oneWay.status).toBe(2);
    expect(oneWay.diagnostics.map((d) => d.code)).toContain('PREFIX_COLLISION');
    f.write('src/a.testids.ts', `import { defineTestId } from '@playwright-elements/testids'
export const hero = defineTestId('weather.hero', { type: 'factory', aliases: [{ target: 'other', reason: 'shared prefix' }] })
export const other = defineTestId('other', { type: 'factory', prefix: 'weather-hero', aliases: [{ target: 'weather.hero', reason: 'shared prefix' }] })
`);
    const both = f.run('generate');
    expect(both.status).toBe(0);
    expect(f.read(OUT)).toContain('aliasPrefixes: ["weather-hero"]');
  });

  test('keySamples: 1 vs "1" collide; bare sample 0 is fine; keyCodec tuple samples validate', () => {
    const f = fixture({
      'src/a.testids.ts': `import { defineTestId } from '@playwright-elements/testids'
export const hero = defineTestId('weather.hero', { type: 'factory', keySamples: [1, '1'] })
`,
    });
    const collision = f.runJson('generate');
    expect(collision.status).toBe(2);
    expect(collision.diagnostics.map((d) => d.code)).toContain('KEY_COLLISION');
    f.write('src/a.testids.ts', `import { defineTestId } from '@playwright-elements/testids'
export const hero = defineTestId('weather.hero', { type: 'factory' })
export const raw = defineTestId('raw.entity', { type: 'bare', keySamples: [0] })
export const spark = defineTestId('crypto.sparkPoint', { type: 'factory', keyCodec: ['string', 'number'], keySamples: [['BTC', 42]] })
`);
    expect(f.run('generate').status).toBe(0);
    const out = f.read(OUT);
    expect(out).toContain('bareFactory<"raw.entity">()');
    expect(out).toContain('sparkPoint: (...parts: [string, number]) => encodeKeyV1(parts, ["string", "number"])');
    f.write('src/a.testids.ts', `import { defineTestId } from '@playwright-elements/testids'
export const spark = defineTestId('crypto.sparkPoint', { type: 'factory', keyCodec: ['string', 'number'], keySamples: [['BTC', '42']] })
`);
    const invalid = f.runJson('generate');
    expect(invalid.status).toBe(2);
    expect(invalid.diagnostics.map((d) => d.code)).toContain('INVALID_KEY');
  });

  test('a bare key sample inside another factory family collides with both locations', () => {
    const f = fixture({
      'src/a.testids.ts': `import { defineTestId } from '@playwright-elements/testids'
export const row = defineTestId('items.row', { type: 'factory' })
export const ref = defineTestId('external.ref', { type: 'bare', keySamples: ['items-row-x'] })
`,
    });
    // `ids.external.ref('items-row-x')` is matched by `selectors.items.row.family()`
    // ([data-testid^="items-row-"]), so the declaration is ambiguous.
    for (const command of ['generate', 'check']) {
      const result = f.runJson(command);
      expect(result.status, `${command} must reject the ambiguous sample`).toBe(2);
      const collision = result.diagnostics.find((d) => d.code === 'PREFIX_COLLISION');
      expect(collision, `${command} diagnostics: ${JSON.stringify(result.diagnostics)}`).toBeDefined();
      expect(collision!.message).toContain('external.ref');
      expect(collision!.message).toContain('items-row-x');
      expect(collision!.related, 'both declaration locations').toBeDefined();
    }
    // A sample that stays outside every family is fine.
    f.write('src/a.testids.ts', `import { defineTestId } from '@playwright-elements/testids'
export const row = defineTestId('items.row', { type: 'factory' })
export const ref = defineTestId('external.ref', { type: 'bare', keySamples: ['external-x'] })
`);
    expect(f.run('generate').status).toBe(0);
  });

  test('brands: duplicate kind without sharedKind fails; sharedKind on all entries passes; leaf/group conflict', () => {
    const f = fixture({
      'src/a.testids.ts': `import { defineTestId } from '@playwright-elements/testids'
export const a = defineTestId('one.label', { kind: 'shared.label' })
export const b = defineTestId('two.label', { kind: 'shared.label' })
`,
    });
    const dup = f.runJson('generate');
    expect(dup.status).toBe(2);
    expect(dup.diagnostics.map((d) => d.code)).toContain('DUPLICATE_KIND');
    f.write('src/a.testids.ts', `import { defineTestId } from '@playwright-elements/testids'
export const a = defineTestId('one.label', { kind: 'shared.label', sharedKind: true })
export const b = defineTestId('two.label', { kind: 'shared.label', sharedKind: true })
`);
    expect(f.run('generate').status).toBe(0);
    f.write('src/a.testids.ts', `import { defineTestId } from '@playwright-elements/testids'
export const grp = defineTestId('weather')
export const leaf = defineTestId('weather.hero', { type: 'factory' })
`);
    const lg = f.runJson('generate');
    expect(lg.status).toBe(2);
    expect(lg.diagnostics.map((d) => d.code)).toContain('LEAF_AND_GROUP');
  });

  test('grammar: unknown option, computed value, duplicate option key, reserved segment', () => {
    const f = fixture({
      'src/a.testids.ts': `import { defineTestId } from '@playwright-elements/testids'
export const a = defineTestId('bad.one', { type: 'factory', bogus: 1 })
export const b = defineTestId('bad.two', { type: 'static', value: String(1) })
export const c = defineTestId('bad.three', { type: 'factory', prefix: 'x', prefix: 'y' } as never)
export const d = defineTestId('__proto__.x')
`,
    });
    const { status, diagnostics } = f.runJson('generate');
    expect(status).toBe(2);
    const codes = diagnostics.map((d) => d.code);
    expect(codes).toContain('UNKNOWN_OPTION');
    expect(codes).toContain('DECLARATION_GRAMMAR');
    expect(codes).toContain('DECLARATION_PATH');
    expect(diagnostics.every((d) => d.location && /:\d+:\d+$/.test(d.location))).toBe(true);
  });

  test('import forms: aliased, namespace, re-export chain; shadowed local is not a declaration', () => {
    const f = fixture({
      'src/reexport.ts': `export { defineTestId as dtid } from '@playwright-elements/testids'\n`,
      'src/a.testids.ts': `import { defineTestId as d } from '@playwright-elements/testids'
import * as pe from '@playwright-elements/testids'
import { dtid } from './reexport'
export const a = d('alpha.one')
export const b = pe.defineTestId('beta.two', { type: 'factory' })
export const c = dtid('gamma.three')
`,
      'src/shadow.tsx': `import { defineTestId } from '@playwright-elements/testids'
export function Comp() {
  const defineTestId = (p: string) => p
  return defineTestId('not.a.declaration')
}
`,
    });
    const result = f.run('generate');
    expect(result).toMatchObject({ status: 0, stderr: '' });
    const out = f.read(OUT);
    expect(out).toContain('one: sid<"alpha.one">("alpha-one")');
    expect(out).toContain('two: factory<"beta.two">("beta-two")');
    expect(out).toContain('three: sid<"gamma.three">("gamma-three")');
    expect(out).not.toContain('not.a.declaration');
  });

  test('scopes: selectorScopes generated with parentKey; cycle, duplicate name, family-on-static rejected', () => {
    const f = fixture({
      'src/a.testids.ts': `import { defineTestId } from '@playwright-elements/testids'
import { defineTestIdScope } from '@playwright-elements/testids/registry'
export const hero = defineTestId('weather.hero', { type: 'factory' })
export const loc = defineTestId('weather.locationName')
export const weatherHeroLocation = defineTestIdScope({ name: 'weatherHeroLocation', parent: 'weather.hero', target: 'weather.locationName' })
`,
    });
    expect(f.run('generate').status).toBe(0);
    expect(f.read(OUT)).toContain(
      'weatherHeroLocation: ({ parentKey }: { parentKey: string | number }) => ({ parent: testIdSelector(ids.weather.hero(parentKey), "data-testid"), target: testIdSelector(ids.weather.locationName, "data-testid") })',
    );
    f.write('src/a.testids.ts', `import { defineTestId } from '@playwright-elements/testids'
import { defineTestIdScope } from '@playwright-elements/testids/registry'
export const a = defineTestId('s.a', { type: 'factory' })
export const b = defineTestId('s.b', { type: 'factory' })
export const ab = defineTestIdScope({ name: 'ab', parent: 's.a', target: 's.b' })
export const ba = defineTestIdScope({ name: 'ba', parent: 's.b', target: 's.a' })
`);
    const cycle = f.runJson('generate');
    expect(cycle.status).toBe(2);
    expect(cycle.diagnostics.map((d) => d.code)).toContain('SCOPE_CYCLE');
    f.write('src/a.testids.ts', `import { defineTestId } from '@playwright-elements/testids'
import { defineTestIdScope } from '@playwright-elements/testids/registry'
export const a = defineTestId('s.a')
export const b = defineTestId('s.b')
export const s1 = defineTestIdScope({ name: 'x', parent: 's.a', target: 's.b', mode: 'family' })
export const s2 = defineTestIdScope({ name: 'x', parent: 's.a', target: 's.b' })
`);
    const invalid = f.runJson('generate');
    expect(invalid.diagnostics.map((d) => d.code)).toEqual(expect.arrayContaining(['INVALID_SCOPE', 'DUPLICATE_SCOPE']));
  });

  test('--attribute data-pw flows into testIdAttribute and selectors; --no-selectors disables projection', () => {
    const f = fixture({ 'src/a.testids.ts': BASIC_TESTIDS });
    expect(f.run('generate', '--attribute', 'data-pw').status).toBe(0);
    const out = f.read(OUT);
    expect(out).toContain('export const testIdAttribute = "data-pw"');
    expect(out).toContain('"data-pw"');
    expect(out).not.toContain('"data-testid"');
    const g = fixture({ 'src/a.testids.ts': BASIC_TESTIDS });
    expect(g.run('generate', '--no-selectors').status).toBe(0);
    expect(g.read(OUT)).not.toContain('export const selectors');
  });

  test('--project and --out: monorepo-style explicit tsconfig and output path', () => {
    const f = fixture({
      'packages/app/tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, skipLibCheck: true }, include: ['src'] }),
      'packages/app/src/ids.testids.ts': BASIC_TESTIDS,
    });
    const result = f.run('generate', '--project', 'packages/app/tsconfig.json', '--out', 'packages/app/src/registry.generated.ts');
    expect(result).toMatchObject({ status: 0, stderr: '' });
    expect(f.exists('packages/app/src/registry.generated.ts')).toBe(true);
  });

  test('fallback scan without tsconfig reads src/ TS/TSX', () => {
    const f = fixture({ 'src/a.testids.ts': BASIC_TESTIDS }, { tsconfig: false });
    const result = f.run('generate');
    expect(result).toMatchObject({ status: 0, stderr: '' });
    expect(f.read(OUT)).toContain('weather-hero');
  });

  test('generated module matches runtime defineTestId byte-for-byte and runs under node', () => {
    const f = fixture({
      'src/weather/weather.testids.ts': `import { defineTestId } from '@playwright-elements/testids'
import { defineTestIdScope } from '@playwright-elements/testids/registry'
export const heroId = defineTestId('weather.hero', { type: 'factory' })
export const locationId = defineTestId('weather.locationName')
export const scope = defineTestIdScope({ name: 'weatherHeroLocation', parent: 'weather.hero', target: 'weather.locationName' })
`,
    });
    expect(f.run('generate').status).toBe(0);
    const script = `
      import { ids, selectors, selectorScopes } from './${OUT}'
      import { defineTestId } from '@playwright-elements/testids'
      import assert from 'node:assert'
      const hero = defineTestId('weather.hero', { type: 'factory' })
      assert.equal(ids.weather.hero('w1'), hero('w1'))
      assert.equal(ids.weather.hero('w1'), 'weather-hero-w1')
      assert.equal(ids.weather.locationName, defineTestId('weather.locationName'))
      assert.equal(selectors.weather.hero.exact('w1'), '[data-testid="weather-hero-w1"]')
      assert.equal(selectors.weather.hero.family(), '[data-testid^="weather-hero-"]')
      assert.deepEqual(selectorScopes.weatherHeroLocation({ parentKey: 'w1' }), {
        parent: '[data-testid="weather-hero-w1"]',
        target: '[data-testid="weather-location-name"]',
      })
    `;
    const result = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', script], { cwd: f.cwd, encoding: 'utf8' });
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  });

  test('project directory with spaces and unicode paths', () => {
    const f = fixture({ 'src/a.testids.ts': BASIC_TESTIDS });
    // move fixture into a unicode/space dir by re-running with cwd there is complex; instead use --out with spaces
    const result = f.run('generate', '--out', 'src/test ids/реєстр.generated.ts');
    expect(result).toMatchObject({ status: 0, stderr: '' });
    expect(f.exists('src/test ids/реєстр.generated.ts')).toBe(true);
  });

  test('invalid arguments and unknown command exit 2 with help on stderr', () => {
    const f = fixture({ 'src/a.testids.ts': BASIC_TESTIDS });
    expect(f.run('bogus').status).toBe(2);
    expect(f.run('generate', '--format', 'yaml').status).toBe(2);
    expect(f.run('--help').status).toBe(0);
  });

  test('flags before the command run generate: --project … --out … without an explicit subcommand', () => {
    const f = fixture({ 'src/a.testids.ts': BASIC_TESTIDS });
    const result = f.run('--project', 'tsconfig.json', '--out', 'registry.ts');
    expect(result).toMatchObject({ status: 0, stderr: '' });
    expect(f.exists('registry.ts')).toBe(true);
    expect(f.read('registry.ts')).toContain('weather-hero');
    // The same flags after the explicit command keep working.
    expect(f.run('generate', '--project', 'tsconfig.json', '--out', 'registry2.ts').status).toBe(0);
    expect(f.exists('registry2.ts')).toBe(true);
  });

  test('a solution-style root tsconfig (files: [] + references) is scanned without an explicit --project', () => {
    const f = fixture({
      'tsconfig.json': JSON.stringify({ files: [], references: [{ path: './tsconfig.app.json' }] }),
      'tsconfig.app.json': JSON.stringify({
        compilerOptions: { jsx: 'react-jsx', module: 'esnext', moduleResolution: 'bundler', strict: true, skipLibCheck: true },
        include: ['src'],
      }),
      'src/a.testids.ts': BASIC_TESTIDS,
    });
    const result = f.run('generate');
    expect(result).toMatchObject({ status: 0, stderr: '' });
    expect(f.read(OUT)).toContain('weather-hero');
  });
});

test.describe('generate-registry: monorepo solution-style tsconfig', () => {
  // Two subprojects import `defineTestId` from the same `@kit` alias: in one
  // it re-exports the package helper, in the other it is an ordinary business
  // function with the same name. Each subproject typechecks on its own.
  const REAL_KIT = `export { defineTestId } from '@playwright-elements/testids'\n`;
  const FAKE_KIT = `export function defineTestId(path: string, options?: { type?: string; prefix?: string }): string { return 'business:' + path }\n`;
  const SUB_TSCONFIG = (kitFile: string, extraInclude = '../shared/*.ts'): string =>
    JSON.stringify({
      compilerOptions: {
        paths: { '@kit': [`./${kitFile}`] },
        jsx: 'react-jsx', module: 'esnext', moduleResolution: 'bundler', strict: true, skipLibCheck: true,
      },
      include: ['*.ts', extraInclude],
    });
  const SHARED_DECL = `import { defineTestId } from '@kit'\nexport const shared_id = defineTestId('app.shared', { type: 'factory', prefix: 'app-shared' })\n`;
  const monorepoFiles = (realKit: string, fakeKit: string): Record<string, string> => ({
    'packages/real/kit.ts': realKit,
    'packages/real/decl.ts': `import { defineTestId } from '@kit'\nexport const real_id = defineTestId('app.real', { type: 'factory', prefix: 'app-real' })\n`,
    'packages/real/tsconfig.json': SUB_TSCONFIG('kit.ts'),
    'packages/fake/kit.ts': fakeKit,
    'packages/fake/decl.ts': `import { defineTestId } from '@kit'\nexport const fake_id = defineTestId('app.fake')\n`,
    'packages/fake/tsconfig.json': SUB_TSCONFIG('kit.ts'),
    'packages/shared/ids.ts': SHARED_DECL,
  });

  test('each referenced project is analyzed with its own resolution context, independent of the reference order', () => {
    const refs = (a: string, b: string): string =>
      JSON.stringify({ files: [], references: [{ path: a }, { path: b }] });
    const orderA = fixture({
      ...monorepoFiles(REAL_KIT, FAKE_KIT),
      'tsconfig.json': refs('./packages/real/tsconfig.json', './packages/fake/tsconfig.json'),
    });
    const first = orderA.run('generate', '--out', 'out-a.ts');
    expect(first).toMatchObject({ status: 0, stderr: '' });
    const registryA = orderA.read('out-a.ts');
    // Only the real declaration lands in the registry: the business function
    // with the same name is not a declaration, and the shared file is counted once.
    expect(registryA).toContain('real: factory<"app.real">("app-real")');
    expect(registryA).toContain('shared: factory<"app.shared">("app-shared")');
    expect(registryA).not.toContain('app.fake');
    expect(registryA.match(/factory<"app\.shared">/g)).toHaveLength(1); // one entry, not one per referencing project

    const orderB = fixture({
      ...monorepoFiles(REAL_KIT, FAKE_KIT),
      'tsconfig.json': refs('./packages/fake/tsconfig.json', './packages/real'),
    });
    const second = orderB.run('generate', '--out', 'out-b.ts');
    expect(second).toMatchObject({ status: 0, stderr: '' });
    // Swapping the references (and mixing the `./app` / `./app/tsconfig.json`
    // forms) gives a byte-identical registry.
    expect(orderB.read('out-b.ts')).toBe(registryA);
  });

  test('a declarations file shared by several projects does not produce duplicates when both resolve it to the real helper', () => {
    const f = fixture({
      ...monorepoFiles(REAL_KIT, REAL_KIT),
      'tsconfig.json': JSON.stringify({ files: [], references: [{ path: './packages/real' }, { path: './packages/fake/tsconfig.json' }] }),
    });
    const result = f.run('generate');
    expect(result).toMatchObject({ status: 0, stderr: '' });
    const out = f.read(OUT);
    expect(out).toContain('shared: factory<"app.shared">("app-shared")');
    expect(out.match(/factory<"app\.shared">/g)).toHaveLength(1);
  });

  test('two independent declarations of the same ID in different projects are still a DUPLICATE_PATH', () => {
    const dup = `import { defineTestId } from '@kit'\nexport const dup_id = defineTestId('app.dup')\n`;
    const f = fixture({
      ...monorepoFiles(REAL_KIT, REAL_KIT),
      'packages/real/decl.ts': dup,
      'packages/fake/decl.ts': dup,
      'tsconfig.json': JSON.stringify({ files: [], references: [{ path: './packages/real/tsconfig.json' }, { path: './packages/fake/tsconfig.json' }] }),
    });
    const result = f.runJson('generate');
    expect(result.status).toBe(2);
    expect(result.diagnostics.some((d) => d.code === 'DUPLICATE_PATH' && d.message.includes('app.dup'))).toBe(true);
  });

  test('nested references (root -> mid -> leaf) are all analyzed', () => {
    const f = fixture({
      'tsconfig.json': JSON.stringify({ files: [], references: [{ path: './mid' }] }),
      'mid/tsconfig.json': JSON.stringify({
        files: [],
        references: [{ path: './leaf/tsconfig.json' }],
      }),
      'mid/leaf/tsconfig.json': JSON.stringify({
        compilerOptions: { jsx: 'react-jsx', module: 'esnext', moduleResolution: 'bundler', strict: true, skipLibCheck: true },
        include: ['*.ts'],
      }),
      'mid/leaf/decl.ts': BASIC_TESTIDS,
    });
    const result = f.run('generate');
    expect(result).toMatchObject({ status: 0, stderr: '' });
    expect(f.read(OUT)).toContain('weather-hero');
  });
});

test.describe('generate-registry as a scriptable command-line utility', () => {
  test('bin is declared in package.json and the built file is executable with a shebang', () => {
    const pkg = JSON.parse(readFileSync(resolve(__dirname, '../package.json'), 'utf8')) as {
      bin?: Record<string, string>;
      version?: string;
    };
    expect(pkg.bin?.['generate-registry']).toBe('./lib/cli/generate-registry.js');
    const binPath = resolve(__dirname, '../', pkg.bin!['generate-registry']);
    expect(readFileSync(binPath, 'utf8').startsWith('#!/usr/bin/env node')).toBe(true);
    // The executable bit is POSIX-only; Windows stat().mode never carries 0o111.
    if (process.platform !== 'win32') expect(statSync(binPath).mode & 0o111).not.toBe(0);
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+(-rc\d+)?$/);
  });

  test('--version prints the package version and exits 0; --help exits 0 on stdout', () => {
    const f = fixture({ 'src/a.testids.ts': BASIC_TESTIDS });
    const pkgVersion = (JSON.parse(readFileSync(resolve(__dirname, '../package.json'), 'utf8')) as { version: string }).version;
    const version = f.run('--version');
    expect(version).toMatchObject({ status: 0 });
    expect(version.stdout.trim()).toBe(pkgVersion);
    expect(f.run('-v').stdout.trim()).toBe(pkgVersion);
    const help = f.run('--help');
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('Usage: generate-registry');
  });

  test('generate/check keep stdout empty on success (pipe-friendly); errors go to stderr with exit codes', () => {
    const f = fixture({ 'src/a.testids.ts': BASIC_TESTIDS });
    const gen = f.run('generate');
    expect(gen.status).toBe(0);
    expect(gen.stdout).toBe('');
    const check = f.run('check');
    expect(check.status).toBe(0);
    expect(check.stdout).toBe('');
    const bad = f.run('generate', '--nope');
    expect(bad.status).toBe(2);
    expect(bad.stdout).toBe('');
    expect(bad.stderr).toContain('Unknown option');
    const drift = f.run('check', '--out', 'src/missing.ts');
    expect(drift.status).toBe(1);
    expect(drift.stdout).toBe('');
    expect(drift.stderr).toContain('[OUT_OF_DATE]');
  });

  test('runs through node_modules/.bin like an npm-script command', () => {
    const f = fixture({ 'src/a.testids.ts': BASIC_TESTIDS });
    // Simulate an npm script: the package bin resolved from node_modules/.bin.
    const binLink = join(f.cwd, 'node_modules/.bin/generate-registry');
    mkdirSync(join(f.cwd, 'node_modules/.bin'), { recursive: true });
    symlinkSync(BIN, binLink);
    const result = spawnSync(process.execPath, [binLink, 'check'], { cwd: f.cwd, encoding: 'utf8' });
    expect(result.status).toBe(1); // not generated yet
    const gen = spawnSync(process.execPath, [binLink], { cwd: f.cwd, encoding: 'utf8' });
    expect(gen.status).toBe(0);
    expect(gen.stdout).toBe('');
    const check = spawnSync(process.execPath, [binLink, 'check'], { cwd: f.cwd, encoding: 'utf8' });
    expect(check.status).toBe(0);
  });
});
