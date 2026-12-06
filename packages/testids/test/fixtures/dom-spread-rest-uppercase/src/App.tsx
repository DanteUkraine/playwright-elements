import { defineTestId, testIdProps } from '@playwright-elements/testids';

const id = defineTestId('app.root');

// Binding the exact key out is NOT enough: the caller computes the name in
// another case, and the HTML parser lowercases it, so the browser sees
// data-testid. Only the verified helper (or a readable literal) is allowed.
const name = ['DATA', 'TESTID'].join(document.documentElement.dataset.separator ?? '-');
const attrs = Object.fromEntries([[name, 'upper-marker']]);

function Card({ 'data-testid': ignored, ...rest }: Record<string, string>) {
  return <h1 {...rest}>Ready</h1>;
}

export default function App() {
  return (
    <main>
      <Card {...attrs} />
      <h2 {...testIdProps(id)}>Stamped</h2>
    </main>
  );
}
