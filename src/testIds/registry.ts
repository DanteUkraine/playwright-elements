/**
 * Test ID registry scope declarations — re-export from the standalone package.
 *
 * Preserves the import path:
 *   import { defineTestIdScope } from 'playwright-elements/testIds/registry'
 */

export {
  defineTestIdScope,
  isTestIdScope,
} from '@playwright-elements/testids/registry';

export type {
  TestIdScope,
  TestIdScopeInput,
  TestIdScopeMode,
  TestIdScopePath,
} from '@playwright-elements/testids/registry';
