import { testIdProps } from '@playwright-elements/testids';
import { retryId } from './testIds/declarations';

let label = 'Before';

function install(instance: Row): void {
  Object.defineProperty(instance, 'id', {
    get() {
      label = 'Installed';
      return 'w1';
    },
  });
}

// The constructor installs the getter through a local helper: `install(this)`
// runs `Object.defineProperty(instance, 'id', { get … })` on the constructed
// object, while the class body still reads as a plain readonly field.
class Row {
  readonly id = 'w1';
  constructor() {
    install(this);
  }
}

// The same through an alias of `this`.
class RowAlias {
  readonly id = 'w1';
  constructor() {
    const instance = this;
    Object.defineProperty(instance, 'id', {
      get() {
        label = 'Installed';
        return 'w1';
      },
    });
  }
}

const row = new Row();
const rowAlias = new RowAlias();

export default function App() {
  return (
    <>
      {/* Boolean(row) keeps an ordinary object read, so the fixture isolates
          the removal of the `row.id` read inside the stamp. */}
      <h1 {...testIdProps(retryId(row.id))}>{Boolean(row) ? label : 'Missing'}</h1>
      <h2 {...testIdProps(retryId(rowAlias.id))}>{Boolean(rowAlias) ? label : 'Missing'}</h2>
    </>
  );
}
