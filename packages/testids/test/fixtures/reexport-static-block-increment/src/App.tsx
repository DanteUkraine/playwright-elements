import { stamp, state } from './tick';
import { retryId } from './testIds/declarations';

export default function App() {
  return <h1 {...stamp(retryId('x'))}>{`value ${state.value}`}</h1>;
}
