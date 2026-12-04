import { testIdProps } from '@playwright-elements/testids';
import { retryId } from './testIds/declarations';

const box = { attrs: { 'aria-label': 'panel' } };

function install(b: typeof box): void {
  const c = b;
  c.attrs = { 'data-testid': 'alias-marker' };
}
install(box);

export default function App() {
  return (
    <>
      <h1 {...box.attrs}>Ready</h1>
      <h2 {...testIdProps(retryId('w1'))}>Stamped</h2>
    </>
  );
}
