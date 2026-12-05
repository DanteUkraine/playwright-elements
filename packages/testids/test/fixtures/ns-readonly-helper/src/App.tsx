import { testIdProps } from '@playwright-elements/testids';
import * as helpers from './helpers';
import { retryId } from './testIds/declarations';

export default function App() {
  const attrs: Record<string, string> = { title: 'ns' };
  const seen = helpers.read(attrs);
  return (
    <>
      <h1 {...attrs}>{seen}</h1>
      <h2 {...testIdProps(retryId('w1'))}>stamp</h2>
    </>
  );
}
