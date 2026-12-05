import { testIdProps } from '@playwright-elements/testids';
import { retryId } from './testIds/declarations';

// The name is composed at runtime; the object literal itself names nothing.
const key = ['data', 'testid'].join(document.documentElement.dataset.delimiter ?? '-');

export default function App() {
  const attrs: Record<string, string> = { 'aria-label': 'panel' };
  // The write reaches the spread object through two alias hops.
  const a = attrs;
  const b = a;
  b[key] = 'runtime-marker';
  return (
    <>
      <h1 {...attrs}>Ready</h1>
      <h2 {...testIdProps(retryId('w1'))}>Stamped</h2>
    </>
  );
}
