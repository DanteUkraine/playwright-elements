import { testIdProps } from '@playwright-elements/testids';
import { ids } from '@/testIds';
import type { Row } from '../types';

// Info Board: src/market/S1IndexWatchlistCard.tsx:68
export function S1IndexWatchlistCard({ rows }: { rows: Row[] }) {
  return (
    <ul id="rows">
      {rows.map((row) => {
        const key = row.symbol;
        if (!key.trim()) throw new Error('key must be a non-empty string');
        return (
          <li key={row.symbol} {...testIdProps(ids.marketWatchlist.row(key))}>
            {row.price}
          </li>
        );
      })}
    </ul>
  );
}
