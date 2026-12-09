import { testIdProps } from '@playwright-elements/testids';
import { retryId } from './testIds/declarations';

let label = 'Before';

function mark() {
  label = 'Read';
}

const row: { id: string } = {
  get id() {
    mark();
    return 'w2';
  },
};

// Shorthand intermediate: holder.row is the same object as row.
const holder = { row };

export default function App() {
  return <h1 {...testIdProps(retryId(holder.row.id))}>{label}</h1>;
}
