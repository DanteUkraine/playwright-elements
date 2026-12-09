import { testIdProps } from '@playwright-elements/testids';
import { retryId } from './testIds/declarations';

// A pure recursive helper the constructor calls: the analysis must terminate
// on the call cycle, not overflow its stack.
function countdown(n: number): void {
  if (n > 0) countdown(n - 1);
}

class Row {
  readonly id = 'w1';
  constructor() {
    countdown(2);
  }
}

const row = new Row();

export default function App() {
  return <h1 {...testIdProps(retryId(row.id))}>Ready</h1>;
}
