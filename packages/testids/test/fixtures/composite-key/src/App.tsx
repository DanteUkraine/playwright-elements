import { defineTestId, testIdProps } from '@playwright-elements/testids';
import { keys } from './testIds/registry.generated';

const row = defineTestId('items.row', { type: 'factory', keyCodec: ['string', 'number'] });

export default function App() {
  const key = keys.items.row('BTC', 42);
  return <h1 {...testIdProps(row(key))}>Ready</h1>;
}
