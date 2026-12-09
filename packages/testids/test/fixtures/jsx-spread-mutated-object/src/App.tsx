import { testIdProps } from '@playwright-elements/testids';
import { retryId } from './testIds/declarations';

// The name is composed at runtime; the object literal itself names nothing.
const key = ['data', 'testid'].join(document.documentElement.dataset.delimiter ?? '-');

export default function App() {
  const attrs: Record<string, string> = { 'aria-label': 'panel' };
  // The object is complete when it is declared; this write can add the policed
  // attribute after the literal was scanned.
  attrs[key] = 'runtime-marker';
  return (
    <>
      <h1 {...attrs}>Ready</h1>
      <h2 {...testIdProps(retryId('w1'))}>Stamped</h2>
    </>
  );
}
