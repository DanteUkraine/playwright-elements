import { testIdProps } from '@playwright-elements/testids';
import { retryId } from './testIds/declarations';

const key = ['data', 'testid'].join(document.documentElement.dataset.separator ?? '-');

function decorate(...items: Record<string, string>[]): void {
  items[1][key] = 'tuple-marker';
}

export default function App() {
  const attrs: Record<string, string> = { title: 'attrs' };
  const other: Record<string, string> = { title: 'other' };
  const args = [other, attrs] as const;
  decorate(...args);
  return (
    <>
      <h1 {...attrs}>one</h1>
      <h2 {...testIdProps(retryId('w1'))}>two</h2>
    </>
  );
}
