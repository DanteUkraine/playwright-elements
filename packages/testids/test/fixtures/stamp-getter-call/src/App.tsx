import { testIdProps } from '@playwright-elements/testids';
import { retryId } from './testIds/declarations';

let label = 'Before';
function mark() {
  label = 'Read';
}
// The return type says { id: string }; the object it returns has a getter.
function getRow(): { id: string } {
  return {
    get id() {
      mark();
      return 'w1';
    },
  };
}

export default function App() {
  const row = getRow();
  return <h1 {...testIdProps(retryId(row.id))}>{label}</h1>;
}
