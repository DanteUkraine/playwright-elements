import { defineTestId, testIdProps } from '@playwright-elements/testids';

const retryId = defineTestId('app.retry', { type: 'factory' });

export default function App() {
  let label = 'Before';
  const card = {
    get id(): string {
      label = 'Read';
      return 'w1';
    },
  };
  return <h1 {...testIdProps(retryId(card.id))}>{label}</h1>;
}
