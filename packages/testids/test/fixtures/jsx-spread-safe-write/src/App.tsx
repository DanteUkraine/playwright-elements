import { testIdProps } from '@playwright-elements/testids';
import { retryId } from './testIds/declarations';

export default function App() {
  const attrs: Record<string, string> = { 'aria-label': 'panel', title: 'old' };
  // A write to a named key that is not the policed attribute cannot add it, so
  // the spread stays provable and the build must not refuse it.
  attrs.title = 'updated';
  attrs['aria-label'] = 'panel';
  return (
    <>
      <h1 {...attrs}>Ready</h1>
      <h2 {...testIdProps(retryId('w1'))}>Stamped</h2>
    </>
  );
}
