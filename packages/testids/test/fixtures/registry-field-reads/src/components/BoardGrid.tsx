import { testIdProps } from '@playwright-elements/testids';
import { ids } from '@/testIds';
import type { Entry } from '../types';

// Info Board: src/components/BoardGrid.tsx:473
export function BoardGrid({ entries }: { entries: Entry[] }) {
  return (
    <ul id="board">
      {entries.map((entry) => {
        // The key is computed into a const before the element, so the read runs
        // in both modes; only the stamp is removed in production.
        const key = entry.id;
        if (!key.trim()) throw new Error('key must be a non-empty string');
        return (
          <li key={entry.id}>
            <h2 {...testIdProps(ids.card.shell(key))}>{entry.title}</h2>
          </li>
        );
      })}
    </ul>
  );
}
