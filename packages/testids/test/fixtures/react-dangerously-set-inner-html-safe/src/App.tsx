import { defineTestId, testIdProps } from '@playwright-elements/testids';

const id = defineTestId('app.root');

export default function App() {
  // The name comes from runtime data, so the production chunk carries no
  // literal attribute use even though the text child renders it verbatim.
  const attr = document.documentElement.dataset.attrname ?? '';
  return (
    <main>
      <h1 {...testIdProps(id)} dangerouslySetInnerHTML={{ __html: '<span class="ok">Safe</span>' }} />
      <p>{`<span ${attr}="text-only">Shown as text</span>`}</p>
    </main>
  );
}
