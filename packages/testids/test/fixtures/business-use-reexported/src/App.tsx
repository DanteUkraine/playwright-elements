import { testIdProps } from '@playwright-elements/testids';
import { panel } from './barrel';

export default function App() {
  return <h1 {...testIdProps(panel)}>{panel}</h1>;
}
