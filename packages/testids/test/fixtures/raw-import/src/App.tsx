import source from './widgets/Card.tsx?raw';

export default function App() {
  return <pre>{source.length > 0 ? 'raw-loaded' : 'empty'}</pre>;
}
