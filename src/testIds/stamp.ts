/**
 * JSX stamp codec (macro mode) — re-export from the standalone package.
 *
 * Preserves the import path:
 *   import { stampId, assertNoDuplicateStamps } from 'playwright-elements/testIds/stamp'
 */

export {
  TEST_ID_MACRO_NAME,
  STAMP_VALUE_PREFIX,
  STAMP_KEY_SEPARATOR,
  STAMP_RESERVED_SEGMENTS,
  validateStampPath,
  isStampPath,
  validateStampKey,
  encodeStampValue,
  parseStampValue,
  stampId,
  stampProps,
  stampSelector,
  stampExactSelector,
  stampFamilySelector,
  findDuplicateStamps,
  assertNoDuplicateStamps,
} from '@playwright-elements/testids/stamp';

export type { ParsedStamp, StampDuplicate } from '@playwright-elements/testids/stamp';
