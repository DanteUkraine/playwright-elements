import { defineTestId, testIdProps } from '@playwright-elements/testids';
import { ids } from './testIds/registry.generated';

export const rootId = defineTestId('app.root');

let label = 'Before';
function pick(): 'root' {
  label = 'Changed';
  return 'root';
}

// The registry path must be fully static: pick() has a side effect and runs
// only in the E2E lane (where the stamp stays), so the strict build refuses it.
// strict-app covers the static `ids.weather.locationName` control.
export default function App() {
  return <h1 {...testIdProps(ids.app[pick()])}>{label}</h1>;
}
