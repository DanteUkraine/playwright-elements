import { testIdProps } from '@playwright-elements/testids';
import { retryId } from './testIds/declarations';

let label = 'Before';

function mark() {
  label = 'Coerced';
}

// The literal is plain data, but valueOf arrives after initialisation, so the
// unary plus inside the stamp runs it.
const value = { n: 1 };
value.valueOf = () => {
  mark();
  return 7;
};

export default function App() {
  return <h1 {...testIdProps(retryId(+value))}>{label}</h1>;
}
