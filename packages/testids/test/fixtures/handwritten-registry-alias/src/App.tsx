import { sid, testIdProps } from '@playwright-elements/testids';

// A documented hand-written registry shape: builder leaves under a const.
// Reading ids.app.root inside a stamp is registry membership, so the strict
// build treats it like a generated-registry read and removes it from prod.
const atom = sid('app-legacy');
const ids = { app: { root: atom } } as const;

export default function App() {
  return <h1 {...testIdProps(ids.app.root)}>Ready</h1>;
}
