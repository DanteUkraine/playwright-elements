// The value of the spread is one of two objects, and one of them is built by a
// helper: the branch cannot be read as "not the attribute".
const key = ['data', 'testid'].join(document.documentElement.dataset.delimiter ?? '-');

function attrs(): Record<string, string> {
  return { [key]: 'runtime-marker' };
}

export default function App() {
  const ready = true;
  return (
    <main>
      <h1 {...(ready ? attrs() : {})}>Ready</h1>
    </main>
  );
}
