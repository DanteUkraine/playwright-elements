import { defineTestId, testIdProps, type TestId } from '@playwright-elements/testids';
import { ids } from './testIds/registry.generated';

export const retryId = defineTestId('app.retry', { type: 'factory' });

let label = 'Before';
function key() {
  label = 'Changed';
  return 'w1';
}

// The path walk must not step through the call: key() runs only in the E2E
// lane (where the stamp stays), so production would render "Before".
export default function App() {
  return <h1 {...testIdProps(ids.app.retry(key())[0] as TestId)}>{label}</h1>;
}
