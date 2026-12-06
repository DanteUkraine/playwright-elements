import { defineTestId, testIdProps } from '@playwright-elements/testids';

const retryId = defineTestId('app.retry', { type: 'factory' });

// The guard checks the OLD value; the reassignment afterwards is unguarded,
// and in the E2E lane an empty data-key would throw there only.
export default function App() {
  let key = document.documentElement.dataset.old ?? 'valid';
  if (!key.trim()) throw new Error('empty key');
  key = document.documentElement.dataset.key ?? '';
  return <h1 {...testIdProps(retryId(key))}>Ready</h1>;
}
