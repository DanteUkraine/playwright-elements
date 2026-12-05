import { test, expect } from '@playwright/test';
import { makeFixture, BASIC_TESTIDS, OUT, type Fixture } from './cli-fixture';

const fixtures: Fixture[] = [];
function fixture(files: Record<string, string> = {}): Fixture {
  const f = makeFixture(files);
  fixtures.push(f);
  return f;
}

test.afterEach(() => {
  for (const f of fixtures.splice(0)) f.cleanup();
});

const APP = `import { ids } from './testIds/registry.generated'
import { testIdProps, sid } from '@playwright-elements/testids'
import * as pe from '@playwright-elements/testids'
import { testIdProps as stamp } from '@playwright-elements/testids'
declare const external: string
const pickWeather = ids.weather
export const App = () => <>
  <button {...pe.testIdProps(ids.weather.hero('w1'))} />
  <button data-testid="raw-button" />
  <button {...stamp(external)} />
  <button {...stamp(ids.weather.absent)} />
  <button {...stamp(sid('another', 'one'))} />
  {['a'].map(id => <button key={id} {...stamp(pickWeather.retry(id))} />)}
  <section {...testIdProps(pe.defineTestId('weather.inline', { type: 'factory' })('w1'))} />
</>
export const Shadow = () => {
  const stamp = () => ({})
  return <button {...stamp()} />
}
`;

test.describe('generate-registry: discover', () => {
  test('classifies registered / candidate / missing / unresolved; shadowed helper ignored', () => {
    const f = fixture({
      'src/weather/weather.testids.ts': `import { defineTestId } from '@playwright-elements/testids'
export const heroId = defineTestId('weather.hero', { type: 'factory' })
export const locationId = defineTestId('weather.locationName')
export const retryId = defineTestId('weather.retry', { type: 'factory' })
`,
      'src/App.tsx': APP,
    });
    expect(f.run('generate').status).toBe(0);
    const result = f.run('discover');
    expect(result).toMatchObject({ status: 0, stderr: '' });
    const { entries } = JSON.parse(result.stdout);
    const byStatus = (status: string) => entries.filter((e: { status: string }) => e.status === status);
    const registered = byStatus('registered');
    expect(registered.map((e: { path: string[] }) => e.path.join('.')).sort()).toEqual([
      'weather.hero', 'weather.inline', 'weather.retry',
    ]);
    expect(registered.find((e: { path: string[] }) => e.path.join('.') === 'weather.hero').key).toBe("'w1'");
    expect(byStatus('candidate').map((e: { candidate: { value: string } }) => e.candidate.value).sort()).toEqual(['another-one', 'raw-button']);
    expect(byStatus('unresolved').length).toBe(2); // external + absent path
    // the shadowed local stamp is NOT recognized as a stamp -> the button is missing
    expect(byStatus('missing').length).toBe(1);
  });

  test('generated registry import is the resolution root; unknown paths are unresolved, not registered', () => {
    const f = fixture({
      'src/weather/weather.testids.ts': BASIC_TESTIDS,
      'src/App.tsx': `import { ids } from './testIds/registry.generated'\nimport { testIdProps } from '@playwright-elements/testids'\nexport const A = () => <button {...testIdProps(ids.weather.locationName)} />\nexport const B = () => <button {...testIdProps(ids.nope.deep)} />\n`,
    });
    expect(f.run('generate').status).toBe(0);
    const result = f.run('discover');
    const { entries } = JSON.parse(result.stdout);
    expect(entries.find((e: { element: string }) => e.element === 'button' && e.status === 'registered')?.path).toEqual(['weather', 'locationName']);
    expect(entries.filter((e: { status: string }) => e.status === 'unresolved').map((e: { reason: string }) => e.reason)).toContain('Registry path is not present in the generated registry');
  });
});

/**
 * The reasons behind `unresolved` are the whole value of the command: a
 * developer runs `discover` to learn why an element is not attributed, so each
 * way a stamp can fail to resolve is pinned here with its message - and an
 * inline declaration that *is* in the registry resolves like any other path.
 */
test.describe('generate-registry: discover - why an element is unresolved', () => {
  test('every shape the resolver cannot attribute says which shape it was', () => {
    const f = fixture({
      'src/testIds/declarations.ts': `import { defineTestId } from '@playwright-elements/testids'
export const heroId = defineTestId('weather.hero', { type: 'factory' })
export const locationId = defineTestId('weather.locationName')
`,
      'src/testIds/barrel.ts': `export { heroId } from './declarations'
`,
      'src/App.tsx': `import { ids } from './testIds/registry.generated'
import { heroId } from './testIds/barrel'
import { testIdProps, defineTestId } from '@playwright-elements/testids'
declare const dynamic: string
export const A = () => <h1 {...testIdProps(heroId('w1'))} />
export const B = () => <h2 data-testid={dynamic} />
export const C = () => <h3 {...testIdProps()} />
export const D = () => <h4 {...testIdProps(defineTestId('weather.city'))} />
export const E = () => <h5 {...testIdProps(ids.weather.locationName('k'))} />
`,
    });
    expect(f.run('generate').status).toBe(0);
    const result = f.run('discover');
    expect(result.status).toBe(0);
    const { entries } = JSON.parse(result.stdout) as {
      entries: { element: string; status: string; reason?: string; path?: string[]; key?: string }[];
    };
    const byElement = new Map(entries.map((entry) => [entry.element, entry]));

    // A declaration reached through a barrel still resolves to its own path.
    expect(byElement.get('h1')).toMatchObject({ status: 'registered', path: ['weather', 'hero'], key: "'w1'" });
    expect(byElement.get('h2')?.reason).toBe('Computed raw test ID attribute');
    expect(byElement.get('h3')?.reason).toBe('testIdProps without an ID argument');
    // The plain inline declaration form is a resolved path, not an unreadable one.
    expect(byElement.get('h4')).toMatchObject({ status: 'registered', path: ['weather', 'city'] });
    expect(byElement.get('h5')?.reason).toBe('Builder call does not match the registry entry type');
  });

  test('a reassigned let does not report its initial ID; a star-re-exported helper still resolves; sid drops empty parts; a duplicate path is not registered', () => {
    const f = fixture({
      'src/testIds/declarations.ts': `import { defineTestId } from '@playwright-elements/testids'
export const heroId = defineTestId('weather.hero', { type: 'factory' })
export const otherId = defineTestId('weather.other', { type: 'factory' })
export const locationId = defineTestId('weather.locationName')
`,
      'src/star-barrel.ts': `export * from '@playwright-elements/testids'
`,
      'src/App.tsx': `import { ids } from './testIds/registry.generated'
import { testIdProps as stamp } from './star-barrel'
import { sid } from '@playwright-elements/testids'
import { heroId, otherId } from './testIds/declarations'
let id = heroId
id = otherId
export const A = () => <button {...stamp(ids.weather.locationName)} />
export const B = () => <button {...stamp(id('w1'))} />
export const C = () => <button {...stamp(sid('card', '', 'title'))} />
export const D = () => <button {...stamp(ids.weather.hero('w1'))} />
`,
    });
    expect(f.run('generate').status).toBe(0);
    // A duplicate path appears after the registry was generated: generate would
    // reject it, and discover must not report the stamp as cleanly registered.
    f.write('src/testIds/duplicate.ts', `import { defineTestId } from '@playwright-elements/testids'\nexport const heroId2 = defineTestId('weather.hero', { type: 'factory' })\n`);
    expect(f.run('generate').status).toBe(2);
    const result = f.run('discover');
    expect(result.status).toBe(0);
    const { entries } = JSON.parse(result.stdout) as {
      entries: { element: string; status: string; reason?: string; candidate?: { value: string }; path?: string[] }[];
    };
    const buttons = entries.filter((e) => e.element === 'button');
    // A: helper reached through an `export *` barrel is still the package helper.
    const viaStar = buttons.find((e) => e.path?.join('.') === 'weather.locationName');
    expect(viaStar).toMatchObject({ status: 'registered', path: ['weather', 'locationName'] });
    // B: `id` was reassigned, so the initial declaration must not be reported.
    const reassigned = buttons.find((e) => e.status === 'unresolved' && e.path === undefined && !e.candidate);
    expect(reassigned).toBeDefined();
    // C: sid('card', '', 'title') is card-title at runtime, not card--title.
    expect(buttons.find((e) => e.candidate)).toMatchObject({ status: 'candidate', candidate: { value: 'card-title' } });
    // D: the path is declared twice, and generate rejects that registry.
    const duplicated = buttons.find((e) => e.path?.join('.') === 'weather.hero');
    expect(duplicated).toMatchObject({ status: 'unresolved', path: ['weather', 'hero'] });
    expect(duplicated?.reason).toContain('Duplicate declaration path');
  });

  test('different candidates on one JSX element are all reported', () => {
    const f = fixture({
      'src/testIds/declarations.ts': `import { defineTestId } from '@playwright-elements/testids'\nexport const retryId = defineTestId('weather.retry', { type: 'factory' })\n`,
      'src/App.tsx': `import { testIdProps, sid } from '@playwright-elements/testids'\nexport const A = () => <button data-testid="first" {...testIdProps(sid('second'))} />\n`,
    });
    expect(f.run('generate').status).toBe(0);
    const result = f.run('discover');
    expect(result.status).toBe(0);
    const { entries } = JSON.parse(result.stdout) as {
      entries: { element: string; status: string; location: string; candidate?: { value: string } }[];
    };
    const buttons = entries.filter((e) => e.element === 'button');
    // Both candidates of the one element survive: the raw literal AND the sid()
    // stamp — in the browser the later spread wins and sets "second".
    expect(buttons.map((e) => e.status)).toEqual(['candidate', 'candidate']);
    expect(buttons.map((e) => e.candidate?.value).sort()).toEqual(['first', 'second']);
    expect(new Set(buttons.map((e) => e.location)).size).toBe(1);
  });

  test('an identical record from a file shared by two subprojects deduplicates, a different value does not', () => {
    const sub = (extraInclude: string): string =>
      JSON.stringify({
        compilerOptions: { jsx: 'react-jsx', module: 'esnext', moduleResolution: 'bundler', strict: true, skipLibCheck: true },
        include: ['*.tsx', extraInclude],
      });
    const f = fixture({
      'tsconfig.json': JSON.stringify({ files: [], references: [{ path: './app-a' }, { path: './app-b' }] }),
      'app-a/tsconfig.json': sub('../shared/*.tsx'),
      'app-b/tsconfig.json': sub('../shared/*.tsx'),
      // One shared source file analyzed by BOTH subprojects: its record must
      // appear once.
      'shared/Widget.tsx': `import { testIdProps, sid } from '@playwright-elements/testids'\nexport const Widget = () => <button data-testid="shared-first" {...testIdProps(sid('shared-second'))} />\n`,
      'app-a/App.tsx': `export const A = () => <div />\n`,
      'app-b/App.tsx': `export const B = () => <div />\n`,
      'src/testIds/declarations.ts': `import { defineTestId } from '@playwright-elements/testids'\nexport const retryId = defineTestId('weather.retry', { type: 'factory' })\n`,
    });
    // The root tsconfig is the solution file, so discover runs against the
    // whole tree: each subproject analyzes the shared file once.
    const whole = f.run('discover');
    expect(whole.status).toBe(0);
    const { entries } = JSON.parse(whole.stdout) as {
      entries: { location: string; status: string; candidate?: { value: string } }[];
    };
    const sharedRecords = entries.filter((e) => e.location.includes('shared/Widget.tsx'));
    // The shared file was analyzed twice (once per subproject) yet each
    // candidate value appears exactly once.
    expect(sharedRecords.map((e) => e.candidate?.value).sort()).toEqual(['shared-first', 'shared-second']);
  });

  test('a stamp written for another attribute is unresolved under the configured one', () => {
    const f = fixture({
      'src/testIds/declarations.ts': `import { defineTestId } from '@playwright-elements/testids'
export const locationId = defineTestId('weather.locationName')
`,
      'src/App.tsx': `import { ids } from './testIds/registry.generated'
import { testIdProps } from '@playwright-elements/testids'
export const A = () => <h1 {...testIdProps(ids.weather.locationName, 'data-testid')} />
export const B = () => <h2 {...testIdProps(ids.weather.locationName, 'data-pw')} />
`,
    });
    expect(f.run('generate', '--attribute', 'data-pw').status).toBe(0);
    const result = f.run('discover', '--attribute', 'data-pw');
    expect(result.status).toBe(0);
    const { entries } = JSON.parse(result.stdout) as { entries: { element: string; status: string; reason?: string }[] };
    const byElement = new Map(entries.map((entry) => [entry.element, entry]));
    expect(byElement.get('h1')?.reason).toBe('The stamp does not use the configured test ID attribute');
    expect(byElement.get('h2')?.status).toBe('registered');
  });
});
