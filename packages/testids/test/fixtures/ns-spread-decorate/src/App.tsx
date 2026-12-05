import { testIdProps } from '@playwright-elements/testids';
import * as helpers from './helpers';
import { retryId } from './testIds/declarations';

const key = ['data', 'testid'].join(document.documentElement.dataset.separator ?? '-');

export default function App() {
  const attrs: Record<string, string> = { title: 'ns' };
  helpers.decorate(attrs, key);
  return <h1 {...testIdProps(retryId('w1'))} {...attrs}>Ready</h1>;
}
