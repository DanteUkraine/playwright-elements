import { defineTestId, testIdProps } from '@playwright-elements/testids';
import { keys } from './testIds/registry.generated';

export const retryId = defineTestId('app.retry', { type: 'factory', keyCodec: ['string', 'number'] });

export default function App() {
  const value = Number(document.documentElement.dataset.key ?? 'bad');
  if (!Number.isFinite(value)) throw new Error('value must be a finite number');
  const key = keys.app.retry('w1', value);
  return <h1 {...testIdProps(retryId(key))}>Ready</h1>;
}
