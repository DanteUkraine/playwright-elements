import type { Entry, Row, SparkPoint } from './types';
import { BoardGrid } from './components/BoardGrid';
import { S1IndexWatchlistCard } from './market/S1IndexWatchlistCard';
import { Sparkline } from './crypto/Sparkline';

export default function App() {
  const entries: Entry[] = [{ id: 'btc', title: 'Bitcoin' }];
  const rows: Row[] = [{ symbol: 'ETH', price: 3 }];
  const series: SparkPoint[] = [{ openTime: 1712, close: 7 }];
  return (
    <main>
      <h1>Ready</h1>
      <BoardGrid entries={entries} />
      <S1IndexWatchlistCard rows={rows} />
      <Sparkline symbol="BTC" series={series} />
    </main>
  );
}
