import { defineTestId, testIdProps } from '@playwright-elements/testids';

const retryId = defineTestId('app.retry', { type: 'factory' });

export default function App() {
  function render(key: string) {
    if (!key.trim()) throw new Error('Invalid retry key');
    return <h1 {...testIdProps(retryId(key))}>Ready</h1>;
  }
  const holder = { run: () => 'Safe' };
  const note = holder.run();
  const key = 'w1';
  return (
    <main>
      <p id="note">{note}</p>
      {render(key)}
    </main>
  );
}
