import { useState } from 'react';
import { defineTestId, testIdProps } from '@playwright-elements/testids';

const heroId = defineTestId('weather.hero', { type: 'factory' });
const locationId = defineTestId('weather.locationName');
const retryId = defineTestId('weather.retry', { type: 'factory' });

export default function App() {
  const [failed, setFailed] = useState(true);
  const [clicks, setClicks] = useState(0);
  return (
    <section {...testIdProps(heroId('w1'))} className="weather-hero">
      <p {...testIdProps(locationId)}>Kyiv</p>
      {failed ? (
        <button
          {...testIdProps(retryId('w1'))}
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
