// Attribute names are ASCII case-insensitive in the DOM, so `DATA-TESTID` ships
// the very attribute a strict build removes.
export default function App() {
  return (
    <main>
      <h1 DATA-TESTID="uppercase-jsx">Ready</h1>
    </main>
  );
}
