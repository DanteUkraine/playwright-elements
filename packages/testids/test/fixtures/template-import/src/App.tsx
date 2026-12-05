import { useState } from 'react';

const name = 'Card';

export default function App() {
  const [Content, setContent] = useState<null | (() => any)>(null);
  const load = async (): Promise<void> => {
    // A template specifier: no import statement names this module, only the
    // static directory prefix does.
    const module = (await import(`./widgets/${name}.tsx`)) as { Card: () => any };
    setContent(() => module.Card);
  };
  return (
    <main>
      <button id="load" onClick={load}>
        load
      </button>
      {Content ? <Content /> : <p>idle</p>}
    </main>
  );
}
