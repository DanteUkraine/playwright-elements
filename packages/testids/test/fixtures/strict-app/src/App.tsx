import { useState } from 'react';
import { testIdProps } from '@playwright-elements/testids';
import { ids } from './testIds/registry.generated';

export default function App() {
  const [failed, setFailed] = useState(true);
  const [clicks, setClicks] = useState(0);
  return (
    <section {...testIdProps(ids.weather.hero('w1'))} className="hero-card">
      <p {...testIdProps(ids.weather.locationName)}>Kyiv</p>
      {failed ? (
        <button
          {...testIdProps(ids.weather.retry('w1'))}
          onClick={() => {
            setFailed(false);
            setClicks((c) => c + 1);
          }}
        >
          Retry
        </button>
      ) : (
        <span data-clicks={clicks}>ok</span>
      )}
    </section>
  );
}
