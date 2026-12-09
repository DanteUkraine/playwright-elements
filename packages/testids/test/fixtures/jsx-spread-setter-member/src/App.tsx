import { testIdProps } from '@playwright-elements/testids';
import { retryId } from './testIds/declarations';

const box: { attrs: Record<string, string> } = { attrs: { 'aria-label': 'panel' } };

// An accessor installed on the spread member runs when the element reads it.
Object.defineProperty(box, 'attrs', {
  get() {
    return { 'data-testid': 'getter-marker' };
  },
});

export default function App() {
  return (
    <>
      <h1 {...box.attrs}>Ready</h1>
      <h2 {...testIdProps(retryId('w1'))}>Stamped</h2>
    </>
  );
}
