import './side';
import rawSource from './side.ts?raw';

export default function App() {
  // The same module imported normally (analysed and stripped) and as raw text
  // (ships verbatim): on Vite 5 and 8 the ?raw copy of a module that is also
  // bundled normally is not the source text, but the raw copy still must not
  // carry test metadata into production - so the strict build refuses it.
  return <pre>{typeof rawSource === 'string' && rawSource.length > 0 ? 'raw-loaded' : 'empty'}</pre>;
}
