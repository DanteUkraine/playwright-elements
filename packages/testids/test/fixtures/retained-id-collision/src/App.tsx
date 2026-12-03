import { sid, testIdProps } from '@playwright-elements/testids';

const heroId = sid('app-hero');

// The same literal lives on in the app's own data, so the removal of the stamp
// does not remove it from the bundle.
const echo = ['app', 'hero'].join('-');

export default function App() {
  return <h1 {...testIdProps(heroId)}>{echo === 'app-hero' ? 'Ready' : 'Broken'}</h1>;
}
