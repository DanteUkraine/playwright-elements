import { defineTestId, testIdProps } from '@playwright-elements/testids';

const retryId = defineTestId('app.retry', { type: 'factory' });

function relabel(a: Record<string, string>): void {
  a.title = 'b';
}

export default function App() {
  const attrs: Record<string, string> = { title: 'a', 'aria-label': 'x' };
  attrs.title = 'updated';
  relabel(attrs);
  // Replaces box's own property; the binding `attrs` the spread reads is untouched.
  const box = { attrs };
  box.attrs = { ...box.attrs, title: 'c' };
  return (
    <h1 className="app-root" {...attrs} {...testIdProps(retryId('w1'))}>
      safe
    </h1>
  );
}
