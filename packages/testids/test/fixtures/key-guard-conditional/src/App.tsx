import { defineTestId, testIdProps } from '@playwright-elements/testids';

const retryId = defineTestId('app.retry', { type: 'factory' });

// The guard runs only when data-guard="on"; on every other path the empty key
// reaches the factory in the E2E lane and throws there while production
// renders. A conditional guard proves nothing - the strict build refuses.
export default function App() {
  const key = document.documentElement.dataset.key ?? '';
  if (document.documentElement.dataset.guard === 'on') {
    if (!key.trim()) throw new Error('empty key');
  }
  return <h1 {...testIdProps(retryId(key))}>Ready</h1>;
}
