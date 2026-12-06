import { defineTestId, testIdProps } from '@playwright-elements/testids';
import { keys } from './testIds/registry.generated';

const row = defineTestId('items.row', { type: 'factory', keyCodec: ['string', 'number'] });

export default function App() {
  // The codec encoder validates arity and segment types, so the encoded key is
  // valid by construction and needs no runtime guard.
  const key = keys.items.row('BTC', 42);
  return <h1 {...testIdProps(row(key))}>Ready</h1>;
}
