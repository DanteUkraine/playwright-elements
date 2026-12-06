import { defineTestId, testIdProps } from '@playwright-elements/testids';

const heroId = defineTestId('app.hero');

// The const survives bundling as its own binding, so the sink call reads it by
// name - the chunk-level const-alias scan must refuse this in production.
const markup = '<p data-testid="module-const-marker">M</p>';
document.body.insertAdjacentHTML('beforeend', markup);

export default function App() {
  return <h1 {...testIdProps(heroId)}>Ready</h1>;
}
