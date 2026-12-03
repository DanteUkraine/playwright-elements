import { testIdProps } from '@playwright-elements/testids';
import { ids } from '@/testIds';
import type { Entry } from '../types';

// Info Board: src/components/BoardGrid.tsx:473
export function BoardGrid({ entries }: { entries: Entry[] }) {
  return (
    <ul id="board">
      {entries.map((entry) => (
        <li key={entry.id}>
          <h2 {...testIdProps(ids.card.shell(entry.id))}>{entry.title}</h2>
        </li>
      ))}
    </ul>
  );
}
