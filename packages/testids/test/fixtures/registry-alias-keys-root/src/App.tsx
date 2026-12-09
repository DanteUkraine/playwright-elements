import { defineTestId, testIdProps } from '@playwright-elements/testids';
import { ids, keys as encode } from './testIds/registry.generated';

export const retryId = defineTestId('app.retry', { type: 'factory', keyCodec: ['string', 'number'] });

export default function App() {
  const key = encode.app.retry('w1', 42);
  return <h1 {...testIdProps(ids.app.retry(key))}>Ready</h1>;
}
