import { createRoot } from 'react-dom/client';
import { App } from '../app/src/App';

createRoot(document.getElementById('root') as HTMLElement).render(<App keyValue="AAPL" />);
