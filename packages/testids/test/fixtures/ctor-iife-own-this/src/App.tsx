import { testIdProps } from '@playwright-elements/testids';
import { retryId } from './testIds/declarations';

class Row {
  readonly id = 'w1';
  constructor() {
    // A plain function expression invoked immediately has its OWN receiver —
    // undefined in a module — so its `this` is not the constructed instance
    // and the branch never runs at runtime.
    (function (this: object | void) {
      if (this) Object.defineProperty(this, 'id', { value: 'side' });
    })();
  }
}

const row = new Row();

export default function App() {
  return <h1 {...testIdProps(retryId(row.id))}>Ready</h1>;
}
