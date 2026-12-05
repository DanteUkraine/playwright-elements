import { testIdProps } from '@playwright-elements/testids';
import { panel } from './declarations';

export default function App() {
  return <h1 {...testIdProps(panel)}>{panel}</h1>;
}
