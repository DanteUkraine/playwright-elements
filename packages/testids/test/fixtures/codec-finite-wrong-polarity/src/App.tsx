import { defineTestId, testIdProps } from '@playwright-elements/testids';
import { ids, keys } from './testIds/registry.generated';

export const retryId = defineTestId('app.retry', { type: 'factory', keyCodec: ['string', 'number'] });

export default function App() {
  const value = Number(document.documentElement.dataset.key ?? 'bad');
  // Wrong polarity: throws when the value IS finite, lets NaN through.
  if (Number.isFinite(value)) throw new Error('finite');
  const key = keys.app.retry('w1', value);
  return <h1 {...testIdProps(ids.app.retry(key))}>Ready</h1>;
}
