import { defineTestId, testIdProps } from '@playwright-elements/testids';

const retryId = defineTestId('app.retry', { type: 'factory' });

export default function App() {
  function render() {
    return <h1 {...testIdProps(retryId(key))}>Ready</h1>;
  }
  const invoke = (fn: () => unknown) => fn();
  const view = invoke(render);
  const key = 'w1';
  return view;
}
