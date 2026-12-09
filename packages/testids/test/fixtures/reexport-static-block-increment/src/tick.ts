import { testIdProps } from '@playwright-elements/testids';

export { testIdProps as stamp };

export const state = { value: 0 };

// A static block runs when the class is defined, and `++` is a write: the module
// is not a declaration only.
export class Init {
  static {
    state.value++;
  }
}
