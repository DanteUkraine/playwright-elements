import { testIdProps } from '@playwright-elements/testids';
import { caption } from './config';

// `caption` is only a stamp key here: the public value must survive even though
// no code reads it, and the stamp must not.
export const Badge = () => <span {...testIdProps(caption)} className="badge" />;
