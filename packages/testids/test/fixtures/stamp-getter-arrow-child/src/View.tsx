import { testIdProps } from '@playwright-elements/testids';
import { retryId } from './testIds/declarations';
import { label } from './state';

// A component is whatever a JSX tag resolves to: `const View = (…) => …` has no
// name of its own, and the stamp in it still reads the parent's object.
export const View = ({ row }: { row: { id: string } }) => (
  <h1 {...testIdProps(retryId(row.id))}>{label}</h1>
);
