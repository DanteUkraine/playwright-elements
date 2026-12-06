import { createRoot } from 'react-dom/client';
import App from './App';
import { assertNoDuplicateStamps } from '@playwright-elements/testids/stamp';

const dupe = new URLSearchParams(window.location.search).has('dupe');
createRoot(document.getElementById('root')!).render(<App dupe={dupe} />);

window.addEventListener('load', () => {
  setTimeout(() => {
    try {
      assertNoDuplicateStamps(document);
      document.getElementById('probe-result')!.textContent = 'ok';
    } catch (error) {
      document.getElementById('probe-result')!.textContent = String(error);
    }
  }, 0);
});
