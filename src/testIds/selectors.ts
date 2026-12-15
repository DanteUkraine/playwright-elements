/**
 * Test ID selectors for Playwright elements.
 *
 * `$byTestId(id)` is the exact-match helper: it reads an attribute, it never
 * writes one, so it follows the configured attribute name rather than the
 * strip flag. 2.0 keeps the exact form only — the prefix/contains/ends-with
 * builders belonged to the deleted factory API.
 *
 * @packageDocumentation
 */

import { $ } from '../web.element';
import type { TestId } from '@playwright-elements/testids';

/** A CSS attribute value in double quotes. */
const quote = (value: string): string => `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

/**
 * Configurable test ID attribute name.
 * Defaults to 'data-testid' (matching Playwright's default).
 * Updated at runtime by the testIdAttributeBridge fixture, which reads
 * `use.testIdAttribute` from the Playwright config.
 */
let configuredTestIdAttribute = 'data-testid';

/**
 * Sets the test ID attribute name used by `$byTestId`.
 * Called automatically by the testIdAttributeBridge fixture in
 * playwright.test.fixtures.ts to sync with `use.testIdAttribute`.
 *
 * @param attr - The HTML attribute name (e.g. 'data-testid', 'data-pw')
 */
export const setTestIdAttribute = (attr: string): void => {
  configuredTestIdAttribute = attr;
};

/** Returns the currently configured test ID attribute name. */
export const getTestIdAttribute = (): string => configuredTestIdAttribute;

/**
 * Creates a WebElement that matches an element with an exact test ID value.
 *
 * Accepts `TestId | string`: a foreign registry can use `$byTestId` without a
 * brand conversion.
 *
 * @example
 * ```typescript
 * import { $byTestId, stampId } from 'playwright-elements';
 *
 * const header = $byTestId(stampId('board.header'));
 * const panel = $byTestId('panel.root', 'data-pw');
 * ```
 *
 * @param id - The test ID (branded TestId or plain string)
 * @param attr - Optional attribute name (defaults to the configured attribute)
 */
export const $byTestId = (id: TestId | string, attr?: string): ReturnType<typeof $> =>
  $(`[${attr ?? configuredTestIdAttribute}=${quote(String(id))}]`);
