import { defineTestId, testIdProps, testIdValue } from '@playwright-elements/testids';

export const hero = defineTestId('app.hero', { value: 'app-hero' });

let label = 'Before';
const box = { attrs: { 'aria-label': 'p' } as Record<string, string> };
// A statically known policed key written into the object a conditional spread reads.
box.attrs = { ['data-testid']: 'runtime-marker' };

export default function App({ cond = true }: { cond?: boolean }) {
  return (
    <main>
      <h1 {...testIdProps(hero, 'data-testid', 'extra')}>one</h1>
      <h2 data-pw={testIdValue(hero)}>two</h2>
      <h4 data-testid={testIdValue(label += ' After')}>four</h4>
      <h5 {...(cond ? box.attrs : {})}>five</h5>
    </main>
  );
}
