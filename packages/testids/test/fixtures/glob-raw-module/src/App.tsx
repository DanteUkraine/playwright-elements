const raw = import.meta.glob('./widgets/*.tsx', { query: '?raw', eager: true });

export default function App() {
  return <p>{Object.keys(raw).length}</p>;
}
