import { defineTestId, testIdProps } from '@playwright-elements/testids';

const retryId = defineTestId('app.retry', { type: 'factory' });

let label = 'Before';
function mark(value: string): void {
  label = value;
}

class ProxyRow {
  readonly id = 'w1';
  constructor() {
    return new Proxy(this, {
      get(t, k) {
        mark('ProxyCtor');
        return Reflect.get(t, k);
      },
    }) as unknown as ProxyRow;
  }
}

class DefinedRow {
  readonly id = 'w1';
  constructor() {
    Object.defineProperty(this, 'id', {
      get() {
        mark('DefinedCtor');
        return 'w2';
      },
    });
  }
}

const row = { id: 'w1' };
const revocable = Proxy['revocable'](row, {
  get(t, k) {
    mark('Revocable');
    return Reflect.get(t, k);
  },
}).proxy;
const holder = { row };
Object.defineProperty(holder.row, 'id', {
  get() {
    mark('Holder');
    return 'w3';
  },
});

export default function App() {
  const a = new ProxyRow();
  const b = new DefinedRow();
  return (
    <>
      <h1 {...testIdProps(retryId(a.id))}>{label}</h1>
      <h2 {...testIdProps(retryId(b.id))}>{label}</h2>
      <h3 {...testIdProps(retryId(revocable.id))}>{label}</h3>
      <h4 {...testIdProps(retryId(row.id))}>{label}</h4>
    </>
  );
}
