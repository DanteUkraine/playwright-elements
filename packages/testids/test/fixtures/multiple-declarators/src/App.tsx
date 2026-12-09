import { defineTestId, testIdProps } from '@playwright-elements/testids';

const heading = 'Ready', id = defineTestId('app.root');

export default function App() {
  return <h1 {...testIdProps(id)}>{heading}</h1>;
}
