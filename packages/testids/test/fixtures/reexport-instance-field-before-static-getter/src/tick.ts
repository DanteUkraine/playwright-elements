export { testIdProps as stamp } from '@playwright-elements/testids';

// The instance field is declared first, but the read `Init.boot` resolves to
// the STATIC getter on the class object - and runs it at module evaluation.
class Init {
  boot = 0;
  static get boot(): number {
    document.title = 'Initialized';
    return 1;
  }
}

export const boot = Init.boot;
