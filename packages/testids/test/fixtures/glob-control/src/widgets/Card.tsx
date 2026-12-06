import { testIdProps } from '@playwright-elements/testids';

export const Card = () => <div {...testIdProps('app-card')}>card</div>;
