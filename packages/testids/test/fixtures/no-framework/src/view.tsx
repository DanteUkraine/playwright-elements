import { h } from './h';

export const view = (rowId: string) => (
  <main>
    <header {...testIdProps('board.header')}>Board</header>
    <li {...testIdProps('watchlist.row', rowId)}>AAPL</li>
  </main>
);
