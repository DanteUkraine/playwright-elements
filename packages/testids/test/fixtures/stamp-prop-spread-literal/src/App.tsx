import { Child } from './Child';
import { mark } from './state';

const row: { id: string } = {
  get id() {
    mark();
    return 'w1';
  },
};

export default function App() {
  return <Child row={row} />;
}
