import { testIdProps } from '@playwright-elements/testids';
import { hero, root } from './testIds/declarations';

// `app-root` is a CSS class of this application, not a test ID: the strict build
// must strip the stamps and leave the class alone.
export default function App() {
  return (
    <main {...testIdProps(root)} className="app-root" id="board-root">
      <span {...testIdProps(hero)}>ready</span>
    </main>
  );
}
