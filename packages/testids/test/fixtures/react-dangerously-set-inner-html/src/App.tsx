import { defineTestId, testIdProps } from '@playwright-elements/testids';

const id = defineTestId('app.root');

export default function App() {
  return <h1 {...testIdProps(id)} dangerouslySetInnerHTML={{ __html: '<span data-testid="react-html-marker">Ready</span>' }} />;
}
