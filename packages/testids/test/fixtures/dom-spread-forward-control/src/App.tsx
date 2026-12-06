import { useEffect, useRef, useState } from 'react';
import { defineTestId, testIdProps } from '@playwright-elements/testids';

const cardId = defineTestId('app.card');

// The allowed forwarding: a rest binding from a destructuring is the explicit
// projection pattern ONLY when it binds the reserved attribute out of the rest
// ('data-testid': _testId). It lands on the DOM element AFTER the stamp, so the
// forwarded props keep their order, and ref/handlers/ARIA pass through untouched.
function Shell({ label, 'data-testid': _testId, ...rest }: { label: string } & Record<string, unknown>) {
  const ref = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    ref.current?.setAttribute('data-ref', 'attached');
  }, []);
  return (
    <h1 ref={ref} aria-label={label} {...testIdProps(cardId)} {...rest}>
      Ready
    </h1>
  );
}

export default function App() {
  const [clicks, setClicks] = useState(0);
  return (
    <main>
      <Shell label="card" className="title" data-owner="app" />
      <button type="button" className="btn" onClick={() => setClicks((c) => c + 1)}>
        Send {clicks}
      </button>
    </main>
  );
}
