import { sid, testIdProps } from '@playwright-elements/testids';

// Review shapes: a computed key, a const-bound computed key and a local object,
// all spread into JSX. Every one of them used to reach the production DOM.
const KEY = 'data-testid';
const attrs = { 'data-testid': 'object-marker' };

export default function App() {
  return (
    <main>
      <h1 {...testIdProps(sid('app-hero'))}>Ready</h1>
      <p id="computed" {...{ ['data-testid']: 'computed-marker' }}>
        computed
      </p>
      <p id="const-key" {...{ [KEY]: 'const-key-marker' }}>
        const key
      </p>
      <p id="object" {...attrs}>
        local object
      </p>
    </main>
  );
}
