import { testIdProps } from '@playwright-elements/testids';
import { retryId } from './testIds/declarations';

const key = ['data', 'testid'].join(document.documentElement.dataset.delimiter ?? '-');

export default function App() {
  // The spread value is a nested member: the policed key hides one level down in
  // the literal, and a write through the same member after the declaration can
  // add it too.
  const box = { attrs: { 'aria-label': 'panel' } as Record<string, string> };
  box.attrs[key] = 'nested-marker';
  const box2 = { attrs: { [key]: 'nested-computed' } };
  return (
    <>
      <h1 {...box.attrs}>Ready</h1>
      <h3 {...box2.attrs}>Nested</h3>
      <h2 {...testIdProps(retryId('w1'))}>Stamped</h2>
    </>
  );
}
