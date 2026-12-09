export default function App() {
  // The initialiser is plain data; the assignment beside it is what the element
  // really receives.
  let attrs = { 'data-safe': 'x' };
  attrs = { 'data-testid': 'object-marker' };
  return (
    <main>
      <h1 {...attrs}>Ready</h1>
    </main>
  );
}
