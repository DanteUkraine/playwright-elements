import { useEffect, useRef, useState } from 'react';
import { testIdProps } from '@playwright-elements/testids';
import { shell } from './testIds/declarations';

// The animation must key by an identifier the application owns. Reading
// `dataset.testid` here is the integration defect: a strict production build
// strips the attribute, so the key would be undefined in production and defined
// in the E2E lane - the same code, two behaviours.
export default function App() {
  const ref = useRef<HTMLDivElement>(null);
  const [seen, setSeen] = useState('pending');

  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    setSeen(`keyed by ${element.dataset.cardId ?? 'nothing'}`);
  }, []);

  return (
    <div ref={ref} className="card" data-card-id="card-1" {...testIdProps(shell('card-1'))}>
      <p>{seen}</p>
    </div>
  );
}
