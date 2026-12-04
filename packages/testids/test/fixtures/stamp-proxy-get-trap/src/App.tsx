import { testIdProps } from '@playwright-elements/testids';
import { retryId } from './testIds/declarations';

let label = 'Before';

function mark() {
  label = 'ProxyGet';
}

// Every read off a Proxy runs the handler's get trap; the checker sees only the
// target's type, so the construction itself has to clear the read.
const row = new Proxy({ id: 'w1' }, {
  get(target, key) {
    mark();
    return Reflect.get(target, key);
  },
});

export default function App() {
  return <h1 {...testIdProps(retryId(row.id))}>{label}</h1>;
}
