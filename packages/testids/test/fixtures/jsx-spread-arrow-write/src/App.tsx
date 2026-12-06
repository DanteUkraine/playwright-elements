import { testIdProps } from '@playwright-elements/testids';
import { retryId } from './testIds/declarations';

const setAttrs = (b: { attrs: Record<string, string> }): void => {
  b.attrs = { 'data-testid': 'arrow-marker' };
};

const box = { attrs: { 'aria-label': 'panel' } };
setAttrs(box);

export default function App() {
  return (
    <>
      <h1 {...box.attrs}>Ready</h1>
      <h2 {...testIdProps(retryId('w1'))}>Stamped</h2>
    </>
  );
}
