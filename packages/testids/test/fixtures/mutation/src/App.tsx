import { defineTestId, testIdProps } from '@playwright-elements/testids';

const retryId = defineTestId('app.retry', { type: 'factory' });

export default function App() {
  let label = 'Before';
  return <h1 {...testIdProps(retryId((label += ' After')))}>{label}</h1>;
}
