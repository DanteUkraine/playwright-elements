import { defineTestId, testIdProps } from '@playwright-elements/testids';
import { keys } from './testIds/registry.generated';

// alpha and beta share the `app` namespace but carry different codecs.
export const alphaId = defineTestId('app.alpha', { type: 'factory', keyCodec: ['string'] });
export const betaId = defineTestId('app.beta', { type: 'factory', keyCodec: ['string', 'number'] });

export default function App() {
  const key = keys.app.beta('w1', 1);
  return <h1 {...testIdProps(betaId(key))}>Ready</h1>;
}
