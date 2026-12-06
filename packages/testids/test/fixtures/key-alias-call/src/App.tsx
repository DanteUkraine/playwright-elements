import { defineTestId, testIdProps } from '@playwright-elements/testids';

const retryId = defineTestId('app.retry', { type: 'factory' });

export default function App() {
  function render() {
    return <h1 {...testIdProps(retryId(key))}>Ready</h1>;
  }
  const launch = render;
  const view = launch();
  const key = 'w1';
  return view;
}
