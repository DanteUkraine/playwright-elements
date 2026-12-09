import { testIdProps } from '@playwright-elements/testids';
import { retryId } from './testIds/declarations';

let label = 'Before';

function mark() {
  label = 'Read';
}

const row: { id: string } = { id: 'w1' };

// The write goes through an alias: the object bound to `row` gains a getter
// after initialisation, and a scan that only matches the literal's own binding
// never sees it.
const alias = row;
Object.defineProperty(alias, 'id', {
  get() {
    mark();
    return 'w2';
  },
});

export default function App() {
  return <h1 {...testIdProps(retryId(row.id))}>{label}</h1>;
}
