import { testIdProps } from '@playwright-elements/testids';
import { retryId } from './testIds/declarations';
const key = ['data', 'testid'].join(document.documentElement.dataset.separator ?? '-');

// A runtime index cannot be mapped to one argument: every argument from the
// rest position on stays suspect (conservative).
function decorate(index: number, ...items: Record<string, string>[]): void {
  items[index][key] = 'unknown-marker';
}

export default function App() {
  const attrs: Record<string, string> = { title: 'first' };
  const extra: Record<string, string> = { title: 'extra' };
  decorate(1, attrs, extra);
  return (
    <>
      <h1 {...attrs}>first</h1>
      <h2 {...testIdProps(retryId('w1'))}>stamp</h2>
    </>
  );
}
