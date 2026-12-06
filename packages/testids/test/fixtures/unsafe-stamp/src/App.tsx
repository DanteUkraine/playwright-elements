import { defineTestId, testIdProps } from '@playwright-elements/testids';

const heroId = defineTestId('app.hero');

export default function App() {
  return <h1 {...testIdProps(heroId, 'data-pw')}>Ready</h1>;
}
