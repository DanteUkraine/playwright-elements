import { testIdProps } from '@playwright-elements/testids';
import { retryId } from './testIds/declarations';

let label = 'Before';

export default function App() {
  return <h1 {...testIdProps(retryId(({ [label += ' After']: 'ignored', key: 'w1' }).key))}>{label}</h1>;
}
