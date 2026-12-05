import { testIdProps } from '@playwright-elements/testids';
import { retryId } from './testIds/declarations';

let label = 'Before';

// The effect is a separate function, so the test really exercises the indirect
// effect of the operator, not a local assignment.
function mark() {
  label = 'Has';
}

// `in` calls [[HasProperty]] on the right operand: a Proxy runs its has trap.
const target = new Proxy(
  { id: 'w1' },
  {
    has(_t, key) {
      mark();
      return key === 'id';
    },
  },
);

export default function App() {
  return <h1 {...testIdProps(retryId(('id' in target) as unknown as string))}>{label}</h1>;
}
