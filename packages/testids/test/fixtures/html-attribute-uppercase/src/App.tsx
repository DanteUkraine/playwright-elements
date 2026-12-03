import { testIdProps } from '@playwright-elements/testids';
import { hero } from './testIds/declarations';

export default function App() {
  return <h1 {...testIdProps(hero)}>Ready</h1>;
}
