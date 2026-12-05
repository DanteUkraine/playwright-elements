import { defineTestId, testIdProps } from '@playwright-elements/testids';

export default function App() {
  const key = 'w1';
  return <h1 {...testIdProps(defineTestId('app.retry', { type: 'factory' })(key))}>Ready</h1>;
}
