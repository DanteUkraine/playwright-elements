import { testIdProps } from '@playwright-elements/testids';
import { hero } from './testIds/declarations';

const key = ['data', 'testid'].join(document.documentElement.dataset.delimiter ?? '-');

// The helper is a literal in all but name: its member name decides the attribute.
function attrs() {
  return { [key]: 'runtime-marker' };
}

export default function App() {
  return <h1 {...attrs()} {...testIdProps(hero)}>Ready</h1>;
}
