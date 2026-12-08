import { defineTestId, testIdProps } from '@playwright-elements/testids';

const retryId = defineTestId('app.retry', { type: 'factory' });

export default function App() {
  function render() {
    return <h1 {...testIdProps(retryId(key))}>Ready</h1>;
  }
  const holder = { run: render };
  function later() {
    holder.run = () => <h1>Safe</h1>;
  }
  void later;
  const view = holder.run();
  const key = 'w1';
  return view;
}
