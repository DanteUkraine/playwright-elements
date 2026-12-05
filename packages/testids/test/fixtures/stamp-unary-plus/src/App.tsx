import { testIdProps } from '@playwright-elements/testids';
import { retryId } from './testIds/declarations';

let label = 'Before';

// The conversion is a separate function, so the test really exercises the
// indirect effect rather than a local assignment.
function mark() {
  label = 'Coerced';
}

const value = {
  valueOf() {
    mark();
    return 7;
  },
};

export default function App() {
  return <h1 {...testIdProps(retryId(+value))}>{label}</h1>;
}
