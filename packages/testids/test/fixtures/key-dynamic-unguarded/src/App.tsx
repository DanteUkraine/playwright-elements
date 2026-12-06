import { defineTestId, testIdProps } from '@playwright-elements/testids';

const retryId = defineTestId('app.retry', { type: 'factory' });

// The confirmed defect: `const key: string = dataset.key ?? ''` type-checks,
// but `string` admits the empty string. Without an explicit, recognizable
// validation the strict build refuses the stamp; key-validation-parity shows
// the accepted guard form, which runs in BOTH lanes.
export default function App() {
  const key: string = document.documentElement.dataset.key ?? '';
  return <h1 {...testIdProps(retryId(key))}>Ready</h1>;
}
