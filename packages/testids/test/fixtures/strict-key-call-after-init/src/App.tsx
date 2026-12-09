import { defineTestId, testIdProps } from '@playwright-elements/testids';

const retryId = defineTestId('app.retry', { type: 'factory' });

export default function App() {
  function render() {
    return <h1 {...testIdProps(retryId(key))}>Ready</h1>;
  }
  const holder = { run: () => 'safe' };
  const key = 'w1';
  const note = holder.run();
  return (
    <main>
      <p id="note">{note}</p>
      {render()}
    </main>
  );
}
