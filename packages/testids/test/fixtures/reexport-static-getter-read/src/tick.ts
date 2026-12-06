export { testIdProps as stamp } from '@playwright-elements/testids';

// Reading a static getter runs it, and the read happens when this module is
// evaluated - so the module is not declaration-only.
class Init {
  static get boot(): number {
    document.title = 'Initialized';
    return 1;
  }
}

export const boot = Init.boot;
