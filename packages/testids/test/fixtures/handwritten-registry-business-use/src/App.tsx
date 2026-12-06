import { testIdProps } from '@playwright-elements/testids';
import { ids } from './testIds';

const titleId = ids.hero.title;

export default function App() {
  return <h1 {...testIdProps(titleId)}>{titleId}</h1>;
}
