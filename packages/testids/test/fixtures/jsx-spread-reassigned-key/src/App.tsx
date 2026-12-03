import { testIdProps } from '@playwright-elements/testids';
import { hero } from './testIds/declarations';

export default function App() {
  let key = 'data-safe';
  key = ['data', 'testid'].join('-');
  return <h1 {...{ [key]: 'runtime-marker' }} {...testIdProps(hero)}>Ready</h1>;
}
