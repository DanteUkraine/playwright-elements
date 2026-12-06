import { testIdProps, defineTestId } from '@playwright-elements/testids';

const id = defineTestId('app.retry', { type: 'factory' });

let label = 'Before';
// The write is its own statement, so it survives the stamp that reads the value.
label += ' After';
const key = label;
if (!key.trim()) throw new Error('key must be a non-empty string');

export default function App() {
  return <h1 {...testIdProps(id(key))}>{label}</h1>;
}
