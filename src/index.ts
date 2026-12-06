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

export type {
  TestId,
  IdFactory,
  TestIdEntryType,
  TestIdKeySegmentType,
  TestIdKeySample,
  TestIdAliasDeclaration,
  DefineTestIdCommonOptions,
  DefineTestIdKindOptions,
  DefineTestIdStaticOptions,
  DefineTestIdFactoryOptions,
  DefineTestIdBareOptions,
} from './testIds/builder';
export {
  sid,
  factory,
  bareFactory,
  testIdProps,
  testIdValue,
  isIdFactory,
  unsafeId,
  ns,
  assertNoPrefixCollisions,
  defineTestId,
  testIdPathToValue,
} from './testIds/builder';
export { defineTestIdScope, isTestIdScope } from './testIds/registry';
export type {
  TestIdScope,
  TestIdScopeInput,
  TestIdScopeMode,
  TestIdScopePath,
} from './testIds/registry';
export {
  $byTestId,
  $byTestIdPrefix,
  $byTestIdContaining,
  $byTestIdEndingWith,
  setTestIdAttribute,
  getTestIdAttribute,
} from './testIds/selectors';
export {
  createStrippableAttribute,
  createTestIds,
  testIds,
  omitTestIdAttribute,
  TEST_IDS_ENABLED,
  testIdSelector,
  testIdPrefixSelector,
  testIdContainsSelector,
  testIdEndsWithSelector,
} from '@playwright-elements/testids';
export type { StrippableAttribute } from '@playwright-elements/testids';
