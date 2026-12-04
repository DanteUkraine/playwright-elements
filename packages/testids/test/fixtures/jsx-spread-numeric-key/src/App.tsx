// `0` is a static name: the build can read it, compare it and leave it alone.
const attrs = { 0: 'Ready' };

function Info(props: Record<string, unknown>) {
  return <p>{String(props[0])}</p>;
}

export default function App() {
  return (
    <main>
      <h1 {...attrs}>ready</h1>
      <Info {...{ 0: 'Ready' }} />
    </main>
  );
}
