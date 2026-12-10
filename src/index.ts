export { BrowserInstance, Context, BrowserName, usePage } from './browser';
export { WebElement, $, $getByAltText, $getByLabel, $getByPlaceholder, $getByRole, $getByTestId, $getByText,
    $getByTitle, initDesktopOrMobile } from './web.element';
export type { ExpectProvider } from './web.element';
export { test, expect } from './playwright.test.fixtures';
export { buildPageObject } from './page.object.builder';
export type { PageObject } from './page.object.builder';
export { generateIndexFile } from './index.generator';
export type { WatcherManager } from './index.generator';
export type { Options as GenerateIndexFileOptions } from './index.generator';

// Test IDs: the stamp codec and the three runtime exports, plus the exact
// Playwright selector. The 1.x factory/declaration API is gone.
export * from './testIds/stamp';
export * from './testIds/strippable';
export { $byTestId, setTestIdAttribute, getTestIdAttribute } from './testIds/selectors';
