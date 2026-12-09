export default function Watchlist({ listId, symbols }: { listId: string; symbols: string[] }) {
  return (
    <ul {...testIdProps('watchlist.list', listId)}>
      {symbols.map((symbol) => {
        // The key computation stays ordinary component code: the transformer
        // neither moves nor substitutes it. Two lists can hold the same
        // symbol, so the list identity is part of the key.
        const rowKey = `${listId}/${symbol}`;
        return (
          <li key={symbol} {...testIdProps('watchlist.row', rowKey)}>
            <span {...testIdProps('watchlist.rowSymbol', rowKey)}>{symbol}</span>
          </li>
        );
      })}
    </ul>
  );
}
