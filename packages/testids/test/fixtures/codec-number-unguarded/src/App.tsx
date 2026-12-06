import { defineTestId, testIdProps } from '@playwright-elements/testids';
import { keys } from './testIds/registry.generated';

export const retryId = defineTestId('app.retry', { type: 'factory', keyCodec: ['string', 'number'] });

// `Number(...)` is typed number but may be NaN/Infinity, which the codec
// encoder rejects at runtime in the E2E lane only; no guard -> refused.
export default function App() {
  const value = Number(document.documentElement.dataset.key ?? 'bad');
  const key = keys.app.retry('w1', value);
  return <h1 {...testIdProps(retryId(key))}>Ready</h1>;
}
