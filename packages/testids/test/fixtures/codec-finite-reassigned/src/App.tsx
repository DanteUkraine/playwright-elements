import { defineTestId, testIdProps } from '@playwright-elements/testids';
import { ids, keys } from './testIds/registry.generated';

export const retryId = defineTestId('app.retry', { type: 'factory', keyCodec: ['string', 'number'] });

export default function App() {
  let value = Number(document.documentElement.dataset.old ?? '1');
  if (!Number.isFinite(value)) throw new Error('not finite');
  value = Number(document.documentElement.dataset.key ?? 'bad');
  const key = keys.app.retry('w1', value);
  return <h1 {...testIdProps(ids.app.retry(key))}>Ready</h1>;
}
