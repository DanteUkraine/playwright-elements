import { testIdProps } from '@playwright-elements/testids';
import { retryId } from './testIds/declarations';
import { label } from './state';

export function Child({ row }: { row: { id: string } }) {
  return <h1 {...testIdProps(retryId(row.id))}>{label}</h1>;
}
