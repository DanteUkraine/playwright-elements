import Link from 'next/link';
import { Lane } from '../components/Lane';

const SYMBOLS = ['AAPL', 'MSFT'];

function Row({ rowId }: { rowId: string }) {
  return <li {...testIdProps('watchlist.row', rowId)}>{rowId}</li>;
}

export default function Home() {
  return (
    <main {...testIdProps('home.main')}>
      <Link href="/other" {...testIdProps('home.nav')}>
        Other
      </Link>
      <ul>
        {SYMBOLS.map((symbol) => (
          <Row key={symbol} rowId={symbol} />
        ))}
      </ul>
      <Lane level={2} />
    </main>
  );
}
