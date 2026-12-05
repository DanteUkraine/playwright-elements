import { defineTestId, testIdProps } from '@playwright-elements/testids';

const retryId = defineTestId('app.retry', { type: 'factory' });

// The attribute name is composed at runtime, so no literal scan can see that
// these writes add it — only tracing the write to the spread object can.
const key = ['data', 'testid'].join('-');

function decorate({ x, y }: { x: number; y: number }, dst: Record<string, string>): void {
  dst[key] = 'param-marker';
}
function decorateEmpty({}: Record<string, never>, dst: Record<string, string>): void {
  dst[key] = 'empty-marker';
}
const decorateNamed = function named(dst: Record<string, string>): void {
  dst[key] = 'named-marker';
};

const holder: { attrs: Record<string, string> } = { attrs: { title: 'h' } };

const setterAttrs: Record<string, string> = {
  get title(): string {
    return 's';
  },
  set title(v: string) {
    (this as unknown as Record<string, string>)[key] = 'setter-marker';
  },
};

export default function App() {
  const a: Record<string, string> = { title: 'a' };
  decorate({ x: 1, y: 2 }, a);
  const b: Record<string, string> = { title: 'b' };
  decorateEmpty({}, b);
  const c: Record<string, string> = { title: 'c' };
  decorateNamed(c);
  holder.attrs[key] = 'holder-marker';
  setterAttrs.title = 'updated';
  return (
    <>
      <h1 {...a}>one</h1>
      <h2 {...b}>two</h2>
      <h3 {...c}>three</h3>
      <h4 {...holder.attrs}>four</h4>
      <h5 {...setterAttrs}>five</h5>
      <h6 {...testIdProps(retryId('w1'))}>six</h6>
    </>
  );
}
