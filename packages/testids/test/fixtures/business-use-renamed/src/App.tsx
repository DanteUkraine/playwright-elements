import { testIdProps } from '@playwright-elements/testids';
import { panel as appId } from './declarations';

export default function App() {
  return <h1 {...testIdProps(appId)}>{appId}</h1>;
}
