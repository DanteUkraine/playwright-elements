import { defineTestId, testIdProps } from '@playwright-elements/testids';
import raw from './side.tsx?raw';

const heroId = defineTestId('app.hero');

export default function App() {
  return (
    <main>
      <h1 {...testIdProps(heroId)}>Ready</h1>
      <pre>{raw}</pre>
    </main>
  );
}
