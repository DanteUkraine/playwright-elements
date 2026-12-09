export { testIdProps as stamp } from '@playwright-elements/testids';

// A computed member name is evaluated when the class is defined, before any
// instance exists.
export class Init {
  [(document.title = 'Initialized', 'key')]() {}
}
