import { defineTestId, testIdProps } from '@playwright-elements/testids';
import { keys } from './testIds/registry.generated';

export const retryId = defineTestId('app.retry', { type: 'factory', keyCodec: ['string', 'number'] });

export default function App() {
  return <h1 {...testIdProps((keys.app.retry as unknown as () => string)())}>Ready</h1>;
}
