import { createRoot } from 'react-dom/client';
import { testIdProps } from '@playwright-elements/testids';
import { retryId } from '../src/testIds/declarations';

function Admin() {
  return <h1 {...testIdProps(retryId('admin'))}>Admin</h1>;
}

createRoot(document.getElementById('root')!).render(<Admin />);
