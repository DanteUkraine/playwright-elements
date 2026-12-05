import { stamp } from './tick';
import { retryId } from './testIds/declarations';

export default function App() {
  // The title is set by the module that re-exports the stamp, so the text proves
  // the module really ran in this lane.
  return <h1 {...stamp(retryId('x'))}>{document.title}</h1>;
}
