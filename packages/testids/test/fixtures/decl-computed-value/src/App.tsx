import { defineTestId, testIdProps } from '@playwright-elements/testids';

const id = defineTestId('app.root', { ['value']: '' });

export default function App() {
  return <h1 {...testIdProps(id)}>Ready</h1>;
}
