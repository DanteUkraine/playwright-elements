import { testIdProps } from '@playwright-elements/testids';
import { retryId } from './testIds/declarations';

let key = 'data-safe';

export default function App() {
  const box: { attrs: Record<string, string> } = { attrs: { 'aria-label': 'panel' } };
  // Replacing the spread member outright can carry a runtime-composed key.
  box.attrs = { [key]: 'runtime-marker' };
  key = ['data', 'testid'].join('-');
  return (
    <>
      <h1 {...box.attrs}>Ready</h1>
      <h2 {...testIdProps(retryId('w1'))}>Stamped</h2>
    </>
  );
}
