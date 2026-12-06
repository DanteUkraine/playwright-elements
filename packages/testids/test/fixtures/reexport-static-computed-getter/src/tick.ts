export { testIdProps as stamp } from '@playwright-elements/testids';

// The member name is computed, but `name` is a const: reading `Init.boot` runs
// this static getter when the module is evaluated.
const name = 'boot';

class Init {
  static get [name](): number {
    document.title = 'Initialized';
    return 1;
  }
}

export const boot = Init.boot;
