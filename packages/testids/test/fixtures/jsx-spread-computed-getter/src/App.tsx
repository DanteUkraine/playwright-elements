// A member whose name is computed loses every static check: only the accessor
// form of an object literal could hold it, and only the value matters to React.
const key = ['data', 'testid'].join('-');

const attrs = {
  get [key]() {
    return 'getter-marker';
  },
};

export default function App() {
  return (
    <main>
      <h1 {...attrs}>Ready</h1>
    </main>
  );
}
