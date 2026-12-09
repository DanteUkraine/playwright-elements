import { testIdProps } from '@playwright-elements/testids';
import { retryId } from './testIds/declarations';

let label = 'Before';

class C {}

// Installed after the declaration (a direct assignment throws in module code:
// Symbol.hasInstance is non-writable on the class).
Object.defineProperty(C, Symbol.hasInstance, {
  value: (o: unknown) => {
    label = 'HasInstance';
    return true;
  },
});

const x = {};

export default function App() {
  // The instanceof converts nothing itself, but its right operand's
  // Symbol.hasInstance is user code the stamp would delete with it.
  return <h1 {...testIdProps(retryId(x instanceof C))}>{label}</h1>;
}
