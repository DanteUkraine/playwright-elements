import { factory, testIdProps } from '@playwright-elements/testids';

// The review shape: the write sits in the INNER call of a builder chain, so
// proving only the outermost arguments let it vanish with the stamp.
export default function App() {
  let label = 'Before';
  return <div {...testIdProps(factory(label += ' After')('x'))}>{label}</div>;
}
