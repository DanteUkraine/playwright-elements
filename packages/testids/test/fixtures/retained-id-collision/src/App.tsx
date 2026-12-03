import { sid, testIdProps } from '@playwright-elements/testids';

const heroId = sid('app-hero');

// The same literal is ordinary application data here, so a value scan cannot
// tell it from a leaked test ID. The attribute scan still can - and it is the
// attribute that would make this a test hook.
const echo = ['app', 'hero'].join('-');

export default function App() {
  return <h1 {...testIdProps(heroId)}>{echo === 'app-hero' ? 'Ready' : 'Broken'}</h1>;
}
