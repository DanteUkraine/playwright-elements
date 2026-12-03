import { testIdProps } from '@playwright-elements/testids';
import { hero, locationName } from './weather.testids';

// The hoist the docs recommend, over declarations this time: a factory call and a
// static read computed before the element. Pass B must not read either as a use
// of the declaration in business code.
const heroId = hero('w1');
const cityId = locationName;

export default function App() {
  return (
    <section {...testIdProps(heroId)}>
      <p {...testIdProps(cityId)}>Kyiv</p>
    </section>
  );
}
