/**
 * Test IDs, re-exported from `@playwright-elements/testids`.
 *
 * 2.0 has one source of IDs — the stamp — and three runtime exports. The
 * factory/declaration API of 1.x is gone; this barrel keeps the Playwright
 * helpers (`$byTestId`, the attribute bridge) beside the package's survivors.
 *
 * @packageDocumentation
 */

export * from './selectors';
export * from '@playwright-elements/testids/stamp';
export * from '@playwright-elements/testids/strippable';
