import { testIdProps } from '@playwright-elements/testids';
import { retryId } from './testIds/declarations';

class Cfg {
  readonly key = 'w1';
}

const cfg = new Cfg();

export default function App() {
  return <h1 {...testIdProps(retryId(cfg.key))}>Ready</h1>;
}
