import { testIdProps } from '@playwright-elements/testids';
import { retryId } from './testIds/declarations';

let label = 'Before';

function mark() {
  label = 'HasInstance';
}

// `instanceof` reads Symbol.hasInstance off the right operand; the element-access
// spelling `[Symbol['hasInstance']]` is the same key as `Symbol.hasInstance`.
class Gate {
  static [Symbol['hasInstance']](_value: unknown) {
    mark();
    return true;
  }
}

const row = { id: 'w1' };

export default function App() {
  return <h1 {...testIdProps(retryId((row instanceof Gate) as unknown as string))}>{label}</h1>;
}
