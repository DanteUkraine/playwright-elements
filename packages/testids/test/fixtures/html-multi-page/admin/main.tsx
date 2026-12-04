import { createRoot } from 'react-dom/client';
import { testIdProps } from '@playwright-elements/testids';
import { retryId } from '../src/ids';

function Admin() {
  return <h1 {...testIdProps(retryId('admin'))}>admin</h1>;
}

createRoot(document.getElementById('root')!).render(<Admin />);
