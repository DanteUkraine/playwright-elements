import { defineTestId, testIdProps } from '@playwright-elements/testids';

const retryId = defineTestId('app.retry', { type: 'factory' });

// `''` is statically invalid for a factory key: the strict build refuses the
// stamp instead of removing it (and with it the factory's runtime check), so
// production can no longer render what E2E would throw on.
export default function App() {
  return <h1 {...testIdProps(retryId(''))}>Ready</h1>;
}
