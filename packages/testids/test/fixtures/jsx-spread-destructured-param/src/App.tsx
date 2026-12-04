import { testIdProps } from '@playwright-elements/testids';
import { retryId } from './testIds/declarations';

const box = { attrs: { 'aria-label': 'panel' } };

function install({ box: b }: { box: typeof box }): void {
  b.attrs = { 'data-testid': 'destructured-marker' };
}
install({ box });

export default function App() {
  return (
    <>
      <h1 {...box.attrs}>Ready</h1>
      <h2 {...testIdProps(retryId('w1'))}>Stamped</h2>
    </>
  );
}
