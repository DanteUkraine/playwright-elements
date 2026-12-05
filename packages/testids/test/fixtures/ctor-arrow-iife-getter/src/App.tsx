import { testIdProps } from '@playwright-elements/testids';
import { retryId } from './testIds/declarations';

let label = 'Before';

class Row {
  readonly id = 'w1';
  constructor() {
    // An arrow IIFE captures the constructor's `this` and runs now: installing
    // a getter here is an effect on the instance.
    (() => {
      Object.defineProperty(this, 'id', {
        get() {
          label = 'Installed';
          return 'w1';
        },
      });
    })();
  }
}

const row = new Row();

export default function App() {
  return <h1 {...testIdProps(retryId(row.id))}>{Boolean(row) ? label : 'Missing'}</h1>;
}
