import { testIdProps } from '@playwright-elements/testids';
import { retryId } from './testIds/declarations';

let label = 'Before';

function mark() {
  label = 'Read';
}

const row: { id: string } = { id: 'w1' };
const key = 'id';

// Switching the read from `row.id` to `row[key]` must not lose the getter: the
// key is statically known, so the element access reads the same accessor.
Object.defineProperty(row, 'id', {
  get() {
    mark();
    return 'w2';
  },
});

export default function App() {
  return <h1 {...testIdProps(retryId(row[key]))}>{label}</h1>;
}
