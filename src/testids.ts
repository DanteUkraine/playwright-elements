/**
 * Zero-dependency entry point for test IDs.
 *
 * Re-exports the stamp codec and the runtime stripping helpers from
 * `@playwright-elements/testids` — no Playwright, no lodash. Import this path
 * when the caller must not pull the browser automation library:
 *
 *   import { stampId, testIds } from 'playwright-elements/testids'
 *
 * The Playwright-bound selectors (`$byTestId`) live on the main entry point.
 *
 * @packageDocumentation
 */

export * from '@playwright-elements/testids';
