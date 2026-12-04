import { testIdProps } from '@playwright-elements/testids';
import { retryId } from './testIds/declarations';

let label = 'Before';

const target: { id: string } = { id: 'w1' };
const r = Proxy.revocable(target, {
  get(t, p, receiver) {
    label = 'ProxyGet';
    return Reflect.get(t, p, receiver);
  },
});

// A non-stamp read keeps `r` alive, so only the trap read inside the stamp is at stake.
const keepAlive = r.revoke;

export default function App() {
  return <h1 {...testIdProps(retryId(r.proxy.id))}>{label}</h1>;
}
