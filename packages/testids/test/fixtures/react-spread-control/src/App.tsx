import { useState } from 'react';
import { defineTestId, testIdProps } from '@playwright-elements/testids';

const heroId = defineTestId('app.hero');
const items = ['a', 'b'];

export default function App() {
  const [clicks, setClicks] = useState(0);
  const extra = { 'aria-label': 'hero', className: 'from-spread' };
  return (
    <section
      {...testIdProps(heroId)}
      {...extra}
      className="override"
      ref={(element) => {
        if (element) element.setAttribute('data-ref', 'ok');
      }}
      onClick={() => setClicks((count) => count + 1)}
    >
      <button type="button">hit</button>
      <span data-clicks={clicks}>{clicks}</span>
      <ul>
        {items.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
    </section>
  );
}
