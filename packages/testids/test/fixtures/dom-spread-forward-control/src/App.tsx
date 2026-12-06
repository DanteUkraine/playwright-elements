import { useEffect, useRef, useState } from 'react';
import { defineTestId, omitTestIdAttribute, testIdProps } from '@playwright-elements/testids';

const cardId = defineTestId('app.card');

// The allowed forwarding: the verified helper removes the reserved attribute
// case-insensitively at runtime in production (HTML lowercases attribute
// names, so binding out one case variant in a destructuring is NOT enough).
// It lands on the DOM element AFTER the stamp, so the forwarded props keep
// their order, and ref/handlers/ARIA pass through untouched.
function Shell({ label, ...rest }: { label: string } & Record<string, unknown>) {
  const ref = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    ref.current?.setAttribute('data-ref', 'attached');
  }, []);
  return (
    <h1 ref={ref} aria-label={label} {...testIdProps(cardId)} {...omitTestIdAttribute(rest)}>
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
