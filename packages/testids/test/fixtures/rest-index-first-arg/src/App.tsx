import { testIdProps } from '@playwright-elements/testids';
import { retryId } from './testIds/declarations';
const key = ['data', 'testid'].join(document.documentElement.dataset.separator ?? '-');

// `items[1]` is the SECOND argument of the call: the static index selects the
// argument, so writing items[1] must not taint the first argument's spread.
function decorate(...items: Record<string, string>[]): void {
  items[1][key] = 'other-marker';
}

export default function App() {
  const attrs: Record<string, string> = { title: 'first' };
  const other: Record<string, string> = { title: 'second' };
  decorate(attrs, other);
  return (
    <>
      <h1 {...attrs}>first</h1>
      <h2 {...testIdProps(retryId('w1'))}>stamp</h2>
    </>
  );
}
