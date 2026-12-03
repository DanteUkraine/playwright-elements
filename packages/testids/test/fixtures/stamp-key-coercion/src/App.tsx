import { testIdProps } from '@playwright-elements/testids';
import { retryId } from './testIds/declarations';

let label = 'Before';

class Key {
  toString(): string {
    label = 'Coerced';
    return 'w1';
  }
}

const key = new Key();

export default function App() {
  return <h1 {...testIdProps(retryId(`${key}`))}>{label}</h1>;
}
