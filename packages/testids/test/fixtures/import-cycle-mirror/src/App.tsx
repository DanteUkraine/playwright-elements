import { testIdProps } from '@playwright-elements/testids';
import { forwardA } from './cycleA';
import { retryId } from './testIds/declarations';

const key = ['data', 'testid'].join(document.documentElement.dataset.separator ?? '-');

export default function App() {
  const attrs: Record<string, string> = { title: 'cycle' };
  const other: Record<string, string> = { title: 'other' };
  // The cycle mutates only `other`; the spread object is never written into.
  forwardA(other, key);
  return (
    <>
      <h1 {...attrs}>one</h1>
      <h2 {...testIdProps(retryId('w1'))}>two</h2>
    </>
  );
}
