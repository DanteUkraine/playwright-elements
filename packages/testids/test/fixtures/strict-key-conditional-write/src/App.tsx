import { defineTestId, testIdProps } from '@playwright-elements/testids';

const retryId = defineTestId('app.retry', { type: 'factory' });

export default function App() {
  function render() {
    return <h1 {...testIdProps(retryId(key))}>Ready</h1>;
  }
  const holder = { run: render };
  // The branch is false at runtime, so `holder.run` still holds `render`: the
  // write proves nothing about the value the call runs.
  if (document.documentElement.dataset.skip === 'on') holder.run = () => <h1>Safe</h1>;
  const view = holder.run();
  const key = 'w1';
  return view;
}
