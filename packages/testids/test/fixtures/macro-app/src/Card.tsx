import { omitTestIdAttribute } from '@playwright-elements/testids/strippable';

/**
 * The verified forwarding form for props the analysis cannot read.
 *
 * `rest` is opaque: a parent may hand it a `data-testid` under a key computed at
 * render time, and no static scan can see that. The adapter therefore writes the
 * lane's verdict into the helper call, so production drops the reserved key
 * instead of trusting a `process.env` flag a browser bundle never has.
 * macro-browser.spec.ts reads this card's attributes in BOTH lanes.
 */
export default function Card({ title, ...rest }: { title: string }) {
  return (
    <article {...omitTestIdAttribute(rest)}>
      <h2>{title}</h2>
    </article>
  );
}
