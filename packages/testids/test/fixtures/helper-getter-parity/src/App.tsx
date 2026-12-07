import { defineTestId, omitTestIdAttribute, testIdProps } from '@playwright-elements/testids';

const rootId = defineTestId('getter.root');

/**
 * The reserved key is a GETTER with a side effect.
 *
 * The E2E lane hands the object to React, which reads every prop of the spread;
 * a stripping copy that only forwarded the other keys skipped this getter, so
 * the same component rendered "Before" in production and "After" in E2E. Both
 * lanes must read it: build the copy from every own enumerable value, then drop
 * the reserved key.
 *
 * The key is assembled at runtime so the production artifact carries no
 * `data-testid` literal (the strict scan refuses one); the getter returns a
 * marker value, never a declared stamp.
 */
const ATTRIBUTE = ['data', 'testid'].join(document.documentElement.dataset.separator ?? '-');

let text = 'Before';
const forwarded = {
  title: 'Forwarded',
  get [ATTRIBUTE]() {
    text = 'After';
    return 'getter-marker';
  },
};

// Created BEFORE the paragraph below reads `text`: the spread is the only thing
// that can change what the sibling renders.
const card = <div {...omitTestIdAttribute(forwarded as unknown as Record<string, unknown>)} />;

export default function App() {
  return (
    <main title="safe" {...testIdProps(rootId)}>
      {card}
      <p>{text}</p>
    </main>
  );
}
