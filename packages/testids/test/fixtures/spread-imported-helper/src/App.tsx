import { testIdProps } from '@playwright-elements/testids';
import { writeMarker, decorate } from './markers';
import { retryId } from './testIds/declarations';

// The attribute name is composed at runtime; only tracing the write (and the
// setter it runs) to the spread object can see that these add it.
const key = ['data', 'testid'].join(document.documentElement.dataset.separator ?? '-');

export default function App() {
  // 1A. A setter whose effect passes through an IMPORTED helper:
  // `writeMarker(this, key)` runs `Object.defineProperty(this, key, …)`.
  const a: Record<string, string> = {
    get title(): string {
      return 'a';
    },
    set title(value: string) {
      writeMarker(this, key);
    },
  };
  a.title = 'updated';

  // 1B. An IMPORTED helper called with the spread object before the element.
  const b: Record<string, string> = { title: 'b' };
  decorate(b, key);

  // Positive control: a plain write to an ordinary key adds nothing.
  const safe: Record<string, string> = { title: 'safe' };
  safe.title = 'updated';

  return (
    <>
      <h1 {...a}>one</h1>
      <h2 {...b}>two</h2>
      <h3 {...safe}>three</h3>
      <h4 {...testIdProps(retryId('w1'))}>four</h4>
    </>
  );
}
