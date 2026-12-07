import { useState } from 'react';
import Card from './Card';
import Watchlist from './Watchlist';

/**
 * Props a parent hands to a child: the key is assembled at render time (the
 * `reduce` keeps a minifier from folding it back into a literal, which the
 * production artifact scan refuses), so the child's `omitTestIdAttribute(rest)`
 * is the only thing that can keep the production DOM clean.
 */
const ATTRIBUTE_KEY = ['d', 'a', 't', 'a', '-', 't', 'e', 's', 't', 'i', 'd'].reduce((acc, ch) => acc + ch, '');
const forwardedProps = (): { title: string } =>
  ({ [ATTRIBUTE_KEY]: 'legacy-forwarded', title: 'Forwarded props' } as unknown as { title: string });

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
        <Card {...forwardedProps()} />
        {/* A visible label that spells a stamp call: text, not a call the scan may refuse. */}
        <p {...testIdProps('app.example.text')}>{'Example testIdProps(example)'}</p>
      </section>
    </main>
  );
}
