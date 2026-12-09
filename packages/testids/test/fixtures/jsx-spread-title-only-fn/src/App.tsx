import { testIdProps } from '@playwright-elements/testids';
import { retryId } from './testIds/declarations';

function touch(a: typeof attrs): void {
  a.title = 'updated';
}

const attrs: Record<string, string> = { 'aria-label': 'panel', title: 'old' };
touch(attrs);

export default function App() {
  return (
    <>
      <h1 {...attrs}>Ready</h1>
      <h2 {...testIdProps(retryId('w1'))}>Stamped</h2>
    </>
  );
}
