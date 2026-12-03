import { testIdProps } from '@playwright-elements/testids';

// Imported as raw text, so its source ships verbatim: nothing can be removed.
export const Card = () => <div {...testIdProps('app-card')}>card</div>;
