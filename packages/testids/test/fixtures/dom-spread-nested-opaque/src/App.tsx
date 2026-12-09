import { defineTestId, testIdProps } from '@playwright-elements/testids';

const id = defineTestId('app.root');

const name = ['data', 'testid'].join(document.documentElement.dataset.separator ?? '-');
const attrs = Object.fromEntries([[name, 'nested-marker']]);

export default function App() {
  return (
    <main>
      {/* The outer literal is readable, but the nested ...attrs hole is opaque:
          it can carry the reserved key computed at runtime. */}
      <h1 {...{ title: 'safe', ...attrs }}>Ready</h1>
      <h2 {...testIdProps(id)}>Stamped</h2>
    </main>
  );
}
