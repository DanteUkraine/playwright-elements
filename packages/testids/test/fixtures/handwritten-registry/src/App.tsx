import { testIdProps } from '@playwright-elements/testids';
import { ids } from './testIds';

const titleId = ids.hero.title;
const rowId = ids.row('k1');

export default function App() {
  return (
    <div>
      <h1 {...testIdProps(titleId)}>Ready</h1>
      <p {...testIdProps(rowId)}>row</p>
    </div>
  );
}
