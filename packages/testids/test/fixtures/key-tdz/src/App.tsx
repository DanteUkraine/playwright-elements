import { defineTestId, testIdProps } from '@playwright-elements/testids';

const retryId = defineTestId('app.retry', { type: 'factory' });

// The stamp reads `key` inside render(), which runs BEFORE the declaration:
// E2E would throw ReferenceError while the strict build (stamp removed) renders
// fine. The strict build refuses the stamp instead of changing the behaviour.
export default function App() {
  function render() {
    return <h1 {...testIdProps(retryId(key))}>Ready</h1>;
  }
  const view = render();
  const key = 'w1';
  return view;
}
