import { testIdProps } from '@playwright-elements/testids';
import { ids } from '@/testIds';
import type { Row } from '../types';

// Info Board: src/market/S1IndexWatchlistCard.tsx:68
export function S1IndexWatchlistCard({ rows }: { rows: Row[] }) {
  return (
    <ul id="rows">
      {rows.map((row) => (
        <li key={row.symbol} {...testIdProps(ids.marketWatchlist.row(row.symbol))}>
          {row.price}
        </li>
      ))}
    </ul>
  );
}
