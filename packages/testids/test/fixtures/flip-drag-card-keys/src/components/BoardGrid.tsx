import { useState } from 'react';
import { CardShell, type Card } from './CardShell';

/**
 * A drag-and-drop board. The reorder compares the dragged card with the card it
 * is dropped on, and both identities come from `data-card-id` - the attribute the
 * application owns. Reading `data-testid` here would work in the E2E lane and
 * compare `null` in production.
 */
export function BoardGrid({ initial }: { initial: readonly Card[] }) {
  const [cards, setCards] = useState<readonly Card[]>(initial);
  const [dragId, setDragId] = useState<string | null>(null);

  const dropOn = (targetId: string) => {
    const sourceId = dragId;
    setDragId(null);
    if (!sourceId || sourceId === targetId) return;
    setCards((current) => {
      const from = current.findIndex((card) => card.id === sourceId);
      const to = current.findIndex((card) => card.id === targetId);
      if (from === -1 || to === -1) return current;
      const next = [...current];
      const [moved] = next.splice(from, 1);
      next.splice(to, 0, moved);
      return next;
    });
  };

  return (
    <section>
      <ul id="board">
        {cards.map((card) => (
          <CardShell key={card.id} card={card} onDragStart={setDragId} onDropOn={dropOn} />
        ))}
      </ul>
      <p id="order">{cards.map((card) => card.id).join(' ')}</p>
    </section>
  );
}
