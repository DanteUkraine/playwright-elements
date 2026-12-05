import { testIdProps } from '@playwright-elements/testids';
import { ids } from '@/testIds';
import type { SparkPoint } from '../types';

// Info Board: src/crypto/Sparkline.tsx:46 - the only template stamp in the set.
// `point` comes from an object literal in this component, so its fields are
// PropertySignatures; `symbol` is a string and `openTime` a number.
export function Sparkline({ symbol, series }: { symbol: string; series: SparkPoint[] }) {
  return (
    <div id="spark">
      {series.map((point) => (
        <span key={point.openTime} {...testIdProps(ids.crypto.sparkPoint(`${symbol}-${point.openTime}`))}>
          {point.close}
        </span>
      ))}
      <i {...testIdProps(ids.crypto.sparkline)}>sparkline</i>
    </div>
  );
}
