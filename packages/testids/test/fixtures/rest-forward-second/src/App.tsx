import { testIdProps } from '@playwright-elements/testids';
import { retryId } from './testIds/declarations';

const key = ['data', 'testid'].join(document.documentElement.dataset.separator ?? '-');

function inner(...items: Record<string, string>[]): void {
  items[1][key] = 'forwarded-marker';
}

// The write in `inner` hits its SECOND argument, which is this function's
// second parameter — the forwarding must map rest positions to the actual
// argument indexes of the nested call.
function decorate(first: Record<string, string>, second: Record<string, string>): void {
  inner(first, second);
}

export default function App() {
  const attrs: Record<string, string> = { title: 'attrs' };
  const other: Record<string, string> = { title: 'other' };
  decorate(other, attrs);
  return (
    <>
      <h1 {...attrs}>one</h1>
      <h2 {...testIdProps(retryId('w1'))}>two</h2>
    </>
  );
}
