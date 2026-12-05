import { testIdProps } from '@playwright-elements/testids';
import { title } from './config';

// The clause re-exports the value from its module...
export { title } from './config';

// ...while the local binding is only a stamp key, so the removal deletes the
// import. A post-transform net that reads names instead of positions saw the
// surviving clause and failed a correct build with DANGLING_REFERENCE.
export const Heading = () => (
  <h1 {...testIdProps(title)} className="heading">
    Ready
  </h1>
);
