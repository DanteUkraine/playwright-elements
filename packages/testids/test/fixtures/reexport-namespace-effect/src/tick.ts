export { testIdProps as stamp } from '@playwright-elements/testids';

// A namespace compiles to an IIFE: its exported consts are assigned when the
// module is evaluated, so importing this module initialises the page.
export namespace Init {
  export const marker = (document.title = 'Initialized');
}
