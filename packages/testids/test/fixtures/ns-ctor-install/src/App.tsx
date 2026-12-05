import { testIdProps } from '@playwright-elements/testids';
import * as helpers from './helpers';
import { retryId } from './testIds/declarations';

let label = 'Before';

class Row {
  readonly id = 'w1';
  constructor() {
    helpers.install(this, () => {
      label = 'Installed';
    });
  }
}

const row = new Row();

export default function App() {
  return <h1 {...testIdProps(retryId(row.id))}>{Boolean(row) ? label : 'Missing'}</h1>;
}
