import { defineTestId, testIdProps } from '@playwright-elements/testids';

const retryId = defineTestId('app.retry', { type: 'factory' });

export default function App() {
  let raw = document.documentElement.dataset.old ?? 'valid';
  if (!raw.trim()) throw new Error('empty raw');
  raw = document.documentElement.dataset.key ?? '';
  const key = raw;
  return <h1 {...testIdProps(retryId(key))}>Ready</h1>;
}
