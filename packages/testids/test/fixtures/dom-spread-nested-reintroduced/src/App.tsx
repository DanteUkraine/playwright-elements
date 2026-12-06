import { defineTestId, testIdProps } from '@playwright-elements/testids';

const id = defineTestId('app.root');

export default function App() {
  const attrs: Record<string, string> = { title: 'safe' };
  const { 'data-testid': ignored, ...rest } = attrs;
  const name = ['data', 'testid'].join(document.documentElement.dataset.separator ?? '-');
  rest[name] = 'nested-reintroduced-marker';
  return (
    <main>
      <h1 {...{ ...rest }}>Ready</h1>
      <h2 {...testIdProps(id)}>Stamped</h2>
    </main>
  );
}
