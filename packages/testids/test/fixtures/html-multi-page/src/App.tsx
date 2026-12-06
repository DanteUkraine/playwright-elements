import { testIdProps } from '@playwright-elements/testids';
import { retryId } from './ids';

export default function App() {
  return <h1 {...testIdProps(retryId('w1'))}>main</h1>;
}
