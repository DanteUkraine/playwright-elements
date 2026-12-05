import { testIdProps } from '@playwright-elements/testids';

// Info Board shape: the binding is read by a shorthand property AND by a stamp.
// The stamp is deleted; the shorthand must keep the binding alive.
const panel = 'app-panel';
const props = { panel };

export default function App() {
  return (
    <main>
      <h1 {...testIdProps(panel)}>Ready</h1>
      <p id="echo">{String(props.panel.length)}</p>
    </main>
  );
}
