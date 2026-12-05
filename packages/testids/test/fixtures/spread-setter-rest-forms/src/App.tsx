import { defineTestId, testIdProps } from '@playwright-elements/testids';

const retryId = defineTestId('app.retry', { type: 'factory' });

// The attribute name is composed at runtime, so no literal scan can see that
// these writes add it — only tracing the write (and the setter it runs) to the
// spread object can.
const key = ['data', 'testid'].join(document.documentElement.dataset.separator ?? '-');

function writeMarker(target: unknown): void {
  Object.defineProperty(target, key, { enumerable: true, value: 'helper-marker' });
}

function decorate(...items: Record<string, string>[]): void {
  items[1][key] = 'rest-marker';
}

export default function App() {
  // 1. An element-access write `attrs['title'] = …` runs the setter exactly
  //    like the dot form.
  const a: Record<string, string> = {
    get title(): string {
      return 'a';
    },
    set title(value: string) {
      (this as unknown as Record<string, string>)[key] = 'element-marker';
    },
  };
  a['title'] = 'updated';

  // 2. `Reflect.set(attrs, 'title', …)` runs the same setter.
  const b: Record<string, string> = {
    get title(): string {
      return 'b';
    },
    set title(value: string) {
      (this as unknown as Record<string, string>)[key] = 'reflect-marker';
    },
  };
  Reflect.set(b, 'title', 'updated');

  // 3. A descriptor installed with the shorthand method `set(value) { … }`.
  const c: Record<string, string> = { title: 'initial' };
  Object.defineProperty(c, 'title', {
    set(value) {
      (this as unknown as Record<string, string>)[key] = 'shorthand-marker';
    },
  });
  c.title = 'updated';

  // 4. The setter's effect passes through a local helper call.
  const d: Record<string, string> = {
    get title(): string {
      return 'd';
    },
    set title(value: string) {
      writeMarker(this);
    },
  };
  d.title = 'updated';

  // 5. A rest parameter: `items[1]` is the SECOND argument of the call.
  const e: Record<string, string> = { title: 'e' };
  decorate({}, e);

  return (
    <>
      <h1 {...a}>one</h1>
      <h2 {...b}>two</h2>
      <h3 {...c}>three</h3>
      <h4 {...d}>four</h4>
      <h5 {...e}>five</h5>
      <h6 {...testIdProps(retryId('w1'))}>six</h6>
    </>
  );
}
