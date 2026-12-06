import { defineTestId, testIdValue } from '@playwright-elements/testids';

const id = defineTestId('app.root');

export default function App() {
  return <h1 data-testid={testIdValue(id)}>Ready</h1>;
}
