import type { ComponentProps } from 'react';
import { omitTestIdAttribute } from '@playwright-elements/testids/strippable';

function BoardHeader() {
  return <header {...testIdProps('board.header')}>Board</header>;
}

function WatchlistRow({ rowId, symbol }: { rowId: string; symbol: string }) {
  return <li {...testIdProps('watchlist.row', rowId)}>{symbol}</li>;
}

function Panel({ title, ...rest }: { title: string } & ComponentProps<'section'>) {
  return (
    <section {...omitTestIdAttribute(rest)} {...testIdProps('panel.root')}>
      {title}
    </section>
  );
}

export function App() {
  return (
    <main>
      <BoardHeader />
      <ul>
        <WatchlistRow rowId="AAPL" symbol="AAPL" />
        <WatchlistRow rowId="MSFT" symbol="MSFT" />
      </ul>
      <Panel title="Panel" />
    </main>
  );
}
