import { defineTestId, testIdProps } from '@playwright-elements/testids';

const id = defineTestId('app.root');

// The confirmed leak: `title` is destructured out, but the reserved key stays
// in `rest`, and the caller computes the attribute NAME at runtime, so no
// artifact scan can see it. The strict build refuses the rest spread on the
// DOM element because the destructuring does not bind the attribute out.
const name = ['data', 'testid'].join(document.documentElement.dataset.separator ?? '-');
const attrs = Object.fromEntries([[name, 'rest-marker']]);

function Card({ title, ...rest }: Record<string, string>) {
  return <h1 title={title} {...rest}>Ready</h1>;
}

export default function App() {
  return (
    <main>
      <Card title="safe" {...attrs} />
      <h2 {...testIdProps(id)}>Stamped</h2>
    </main>
  );
}
