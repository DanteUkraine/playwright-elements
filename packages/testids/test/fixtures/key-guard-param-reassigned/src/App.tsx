import { defineTestId, testIdProps } from '@playwright-elements/testids';

const retryId = defineTestId('app.retry', { type: 'factory' });

export default function App({ key = 'w1' }: { key?: string }) {
  if (!key.trim()) throw new Error('empty key');
  key = document.documentElement.dataset.key ?? '';
  return <h1 {...testIdProps(retryId(key))}>Ready</h1>;
}
