import { testIdProps } from '@playwright-elements/testids';

export { testIdProps as stamp };

// The default runs when the module is evaluated: the initialiser of the
// declaration says nothing about the binding pattern beside it.
const config: { title?: string } = {};

export const { title = (document.title = 'Initialized') } = config;
