import { testIdProps } from '@playwright-elements/testids';
import { retryId } from './testIds/declarations';

let label = 'Before';
function mark() {
  label = 'Read';
}
// The type says property, the value is an accessor: only the concrete object
// shows that reading `row.id` runs code.
const row: { id: string } = {
  get id() {
    mark();
    return 'w1';
  },
};

export default function App() {
  return <h1 {...testIdProps(retryId(row.id))}>{label}</h1>;
}
