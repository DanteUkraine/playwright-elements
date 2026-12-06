import { defineTestId, testIdProps } from '@playwright-elements/testids';
import { ids, keys } from './testIds/registry.generated';

export const retryId = defineTestId('app.retry', { keyCodec: ['string', 'number'], type: 'factory' });

export default function App() {
  const key = keys.app.retry('w1', 1);
  return <h1 {...testIdProps(ids.app.retry(key))}>Ready</h1>;
}
