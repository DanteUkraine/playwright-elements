import { defineTestId, omitTestIdAttribute, testIdProps } from '@playwright-elements/testids';

const id = defineTestId('app.root');

const name = ['DATA', 'TESTID'].join(document.documentElement.dataset.separator ?? '-');
const attrs = Object.fromEntries([[name, 'upper-marker'], ['title', 'safe']]);

function Card(props: Record<string, string>) {
  const { title, ...rest } = props;
  return <h1 title={title} {...omitTestIdAttribute(rest)}>Ready</h1>;
}

export default function App() {
  return (
    <main>
      <Card {...attrs} />
      <h2 {...testIdProps(id)}>Stamped</h2>
    </main>
  );
}
