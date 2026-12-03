import { testIdProps } from '@playwright-elements/testids';
import { retryId } from './testIds/declarations';

let label = 'Before';
function mark() {
  label = 'Coerced';
}

// An unknown value hides its shape: it can be an object with its own toString.
const key: unknown = {
  toString() {
    mark();
    return 'w1';
  },
};
const obj = {
  toString() {
    mark();
    return 'w2';
  },
};

export default function App() {
  return (
    <main>
      <h1 {...testIdProps(retryId(`${key}`))}>{label}</h1>
      <h2 {...testIdProps(retryId(obj + ''))}>{label}</h2>
    </main>
  );
}
