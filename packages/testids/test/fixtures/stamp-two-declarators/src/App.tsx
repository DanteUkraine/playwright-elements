import { testIdProps } from '@playwright-elements/testids';
import { retryId } from './testIds/declarations';

export default function App() {
  const first = retryId('first'),
    second = retryId('second');
  return (
    <main>
      <h1 {...testIdProps(first)}>First</h1>
      <h2 {...testIdProps(second)}>Second</h2>
    </main>
  );
}
