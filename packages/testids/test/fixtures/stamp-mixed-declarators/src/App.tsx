import { defineTestId, testIdProps } from '@playwright-elements/testids';

export default function App() {
  const declared = defineTestId('app.declared', { type: 'factory' }),
    key = declared('k');
  return <h1 {...testIdProps(key)}>Ready</h1>;
}
