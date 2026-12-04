import { testIdProps } from '@playwright-elements/testids';
import { retryId } from './testIds/declarations';

let label = 'Before';

function mark() {
  label = 'Read';
}

const row: { id: string } = { id: 'w1' };

// Two alias hops: the write reaches row's object through `b`, and a scan that
// follows only one hop never sees it.
const a = row;
const b = a;
Object.defineProperty(b, 'id', {
  get() {
    mark();
    return 'w2';
  },
});

export default function App() {
  return <h1 {...testIdProps(retryId(row.id))}>{label}</h1>;
}
