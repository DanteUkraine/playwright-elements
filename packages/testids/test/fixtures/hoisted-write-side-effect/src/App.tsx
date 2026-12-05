import { factory, testIdProps } from '@playwright-elements/testids';

const ids = { items: { row: factory<'items.row'>('items-row') } };

// The review shape: the write is hoisted into a const whose only reader is the
// stamp. After the stamp goes the binding is dead, so the bundler would drop the
// write with it - hoisting does not make it safe.
export default function App() {
  let label = 'Before';
  const key = ids.items.row(label += ' After');
  return <div {...testIdProps(key)}>{label}</div>;
}
