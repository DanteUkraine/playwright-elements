import { defineTestId, testIdProps } from '@playwright-elements/testids';

const retryId = defineTestId('app.retry', { type: 'factory' });

export default function App() {
  let label = 'Before';
  const key = (label += ' After');
  return <h1 {...testIdProps(retryId(key))}>{label}</h1>;
}
