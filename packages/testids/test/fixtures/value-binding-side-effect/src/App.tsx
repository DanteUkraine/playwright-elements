import { testIdValue } from '@playwright-elements/testids';

let counter = 0;
const bump = (): string => {
  counter += 1;
  return `app-side-${counter}`;
};

export default function App() {
  return <h1 data-testid={testIdValue(bump())}>Ready</h1>;
}
