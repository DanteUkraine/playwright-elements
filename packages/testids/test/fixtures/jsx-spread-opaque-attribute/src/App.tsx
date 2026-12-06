import { sid, testIdProps } from '@playwright-elements/testids';

// A spread the analysis cannot read: the object is built at runtime, so no static
// key is visible. The attribute name still reaches the chunk, and the artifact
// scan is what refuses it.
const attrs = JSON.parse('{"data-testid":"parsed-marker"}') as Record<string, string>;

export default function App() {
  return (
    <main>
      <h1 {...testIdProps(sid('app-hero'))}>Ready</h1>
      <p {...attrs}>parsed</p>
    </main>
  );
}
