import { defineTestId, testIdProps } from '@playwright-elements/testids';

const retryId = defineTestId('app.retry', { type: 'factory' });

export default function App() {
  const key = document.documentElement.dataset.key ?? '';
  {
    const key = 'safe';
    if (!key.trim()) throw new Error('empty key');
  }
  return <h1 {...testIdProps(retryId(key))}>Ready</h1>;
}
