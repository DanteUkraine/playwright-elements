import { testIdProps } from '@playwright-elements/testids';
import { retryId } from './testIds/declarations';
import { install } from './accessors';

let label = 'Before';
const mark = (): void => {
  label = 'Installed';
};

// The constructor installs the getter through an IMPORTED helper:
// `install(this, mark)` runs `Object.defineProperty(instance, 'id', { get … })`.
class RowImported {
  readonly id = 'w1';
  constructor() {
    install(this, mark);
  }
}

// The same through a local arrow the constructor CALLS immediately — the
// function runs now, it is not a declared-for-later closure.
class RowArrow {
  readonly id = 'w1';
  constructor() {
    const setup = (): void => {
      Object.defineProperty(this, 'id', {
        get() {
          mark();
          return 'w1';
        },
      });
    };
    setup();
  }
}

// Positive control: a closure that is only DECLARED (returned for later) does
// not run at construction, and a plain readonly field reads as data.
class RowPlain {
  readonly id = 'w1';
  constructor() {
    this.onInit = () => undefined;
  }
  onInit: () => void = () => undefined;
}

const rowImported = new RowImported();
const rowArrow = new RowArrow();
const rowPlain = new RowPlain();

export default function App() {
  return (
    <>
      <h1 {...testIdProps(retryId(rowImported.id))}>{Boolean(rowImported) ? label : 'Missing'}</h1>
      <h2 {...testIdProps(retryId(rowArrow.id))}>{Boolean(rowArrow) ? label : 'Missing'}</h2>
      <h3 {...testIdProps(retryId(rowPlain.id))}>{Boolean(rowPlain) ? label : 'Missing'}</h3>
    </>
  );
}
