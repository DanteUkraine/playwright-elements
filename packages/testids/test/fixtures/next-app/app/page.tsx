import Link from 'next/link';
import { omitTestIdAttribute } from '@playwright-elements/testids/strippable';
import { Lane } from '../components/Lane';

const SYMBOLS = ['AAPL', 'MSFT'];

function Row({ rowId }: { rowId: string }) {
  return <li {...testIdProps('watchlist.row', rowId)}>{rowId}</li>;
}

export default function Home() {
  return (
    <main {...testIdProps('home.main')}>
      <Nav rest={{ 'data-testid': 'caller', 'aria-label': 'Other page' }} />
      <ul>
        {SYMBOLS.map((symbol) => (
          <Row key={symbol} rowId={symbol} />
        ))}
      </ul>
      <Lane level={2} />
      <p>{'project loader: not run'}</p>
      <p>{'other glob loader: not run'}</p>
    </main>
  );
}

// A caller's attribute rides in through `rest`, and next/link puts what it is given on its <a>.
function Nav({ rest }: { rest: Record<string, string> }) {
  return (
    <Link href="/other" {...omitTestIdAttribute(rest)} {...testIdProps('home.nav')}>
      Other
    </Link>
  );
}
