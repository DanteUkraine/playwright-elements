import { testIdProps } from '@playwright-elements/testids';
import { ids } from '@/testIds';

export interface Card {
  readonly id: string;
  readonly label: string;
}

/**
 * The card owns its stable identity: `data-card-id` is application data and
 * survives a strict build, while the stamp next to it is a test hook that does
 * not. Info Board's FLIP read the stamped attribute instead, so the key vanished
 * from production and the drag reordered the wrong card.
 */
export function CardShell({
  card,
  onDragStart,
  onDropOn,
}: {
  card: Card;
  onDragStart: (id: string) => void;
  onDropOn: (id: string) => void;
}) {
  // The key is computed into a const before the element, so the read runs in
  // both modes; only the stamp is removed in production.
  const key = card.id;
  if (!key.trim()) throw new Error('card id must be a non-empty string');
  return (
    <li
      className="card"
      data-card-id={card.id}
      {...testIdProps(ids.card.shell(key))}
      onDragOver={(event) => event.preventDefault()}
      onDrop={(event) => {
        event.preventDefault();
        const target = event.currentTarget.getAttribute('data-card-id');
        if (target) onDropOn(target);
      }}
    >
      <span
        className="handle"
        draggable
        {...testIdProps(ids.card.dragHandle(key))}
        onDragStart={() => onDragStart(card.id)}
      >
        {card.label}
      </span>
    </li>
  );
}
