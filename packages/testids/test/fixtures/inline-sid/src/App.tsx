import { sid, testIdProps } from '@playwright-elements/testids';

export default function App() {
  return <h1 {...testIdProps(sid('app-hero'))}>Ready</h1>;
}
