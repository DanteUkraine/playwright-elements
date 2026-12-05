import { testIdProps } from '@playwright-elements/testids';

// The module effect the application depends on: it runs when the module is
// evaluated, before any component renders.
document.documentElement.setAttribute('data-boot', 'initialized');

// A stamp reached through a re-export, which is the shape that used to lose the
// effect: the adapter removed the JSX stamp and left a now-unused import whose
// module the next compile step dropped.
export { testIdProps as stamp };
