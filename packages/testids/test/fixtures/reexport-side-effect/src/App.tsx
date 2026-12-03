import { sid } from '@playwright-elements/testids';
import { stamp } from './tick';

export default function App() {
  return <h1 {...stamp(sid('app-hero'))}>Ready</h1>;
}
