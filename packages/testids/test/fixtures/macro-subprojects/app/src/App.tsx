import type { RowKey } from '@domain';

export function App({ keyValue }: { keyValue: RowKey }) {
  return (
    <main {...testIdProps('sub.root')}>
      <span {...testIdProps('sub.row', keyValue)}>{keyValue}</span>
    </main>
  );
}
