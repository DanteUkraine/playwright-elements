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
