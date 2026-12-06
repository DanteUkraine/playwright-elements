import { defineTestId, testIdProps } from '@playwright-elements/testids';

const options = { value: '' } as const;
const id = defineTestId('app.root', { ...options });

export default function App() {
  return <h1 {...testIdProps(id)}>Ready</h1>;
}
