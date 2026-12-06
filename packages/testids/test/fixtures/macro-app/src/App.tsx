import { useState } from 'react';
import Watchlist from './Watchlist';

export default function App({ dupe = false }: { dupe?: boolean }) {
  const [count, setCount] = useState(0);
  return (
    <main>
      <section {...testIdProps('watchlist.root')}>
        <h1>Watchlist</h1>
        <button {...testIdProps('app.counter.button')} onClick={() => setCount((c) => c + 1)}>
          Increment
        </button>
        <span {...testIdProps('app.counter.value')}>{count}</span>
        <Watchlist listId="tech" symbols={['AAPL', 'MSFT']} />
        <Watchlist listId="meme" symbols={['AAPL']} />
        {dupe ? <Watchlist listId="tech" symbols={['AAPL']} /> : null}
      </section>
    </main>
  );
}
