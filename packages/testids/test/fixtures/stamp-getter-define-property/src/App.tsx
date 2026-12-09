import { testIdProps } from '@playwright-elements/testids';
import { retryId } from './testIds/declarations';
import { label, mark } from './state';

// The literal is plain data; the accessor arrives afterwards, so the shape of the
// initialiser says nothing about how the read behaves.
const row: { id: string } = { id: 'w1' };

Object.defineProperty(row, 'id', {
  get() {
    mark();
    return 'w1';
  },
});

export default function App() {
  return <h1 {...testIdProps(retryId(row.id))}>{label}</h1>;
}
