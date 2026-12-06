import { defineTestId, testIdProps } from '@playwright-elements/testids';

const id = defineTestId('app.root');

// The confirmed leak: the attribute NAME is computed at runtime, so no artifact
// scan can see it, and the spread lands on a DOM element where it would render.
// The strict build refuses the opaque spread on the DOM element itself.
const name = ['data', 'testid'].join(document.documentElement.dataset.separator ?? '-');

function Card(props: Record<string, string>) {
  return <h1 {...testIdProps(id)} {...props}>Ready</h1>;
}

export default function App() {
  return <Card {...Object.fromEntries([[name, 'forward-marker']])} />;
}
