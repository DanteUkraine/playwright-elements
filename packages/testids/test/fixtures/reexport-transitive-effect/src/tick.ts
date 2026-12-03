// Re-exporting the helper renamed as `stamp` is an ordinary barrel shape...
export { testIdProps as stamp } from '@playwright-elements/testids';

// ...and the same module initialises the application.
document.title = 'Initialized';
