import { testIdProps } from '@playwright-elements/testids';
import * as helpers from './helpers';
import { retryId } from './testIds/declarations';

const key = ['data', 'testid'].join(document.documentElement.dataset.separator ?? '-');

export default function App() {
  const attrs: Record<string, string> = {
    get title(): string {
      return 'ns';
    },
    set title(value: string) {
      helpers.writeMarker(this, key);
    },
  };
  attrs.title = 'updated';
  return (
    <>
      <h1 {...attrs}>one</h1>
      <h2 {...testIdProps(retryId('w1'))}>two</h2>
    </>
  );
}
