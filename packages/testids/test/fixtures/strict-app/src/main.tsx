import { createRoot } from 'react-dom/client';
import App from './App';
import { boot } from './side-effect';

boot();
createRoot(document.getElementById('root')!).render(<App />);
