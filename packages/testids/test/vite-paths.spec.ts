/**
 * Unit contract of the canonical path key shared by the strict analysis and
 * the Vite hooks.
 *
 * On Windows, `transform` receives posix module ids while the entry scan and
 * the TypeScript resolver produce paths that can differ in separator style and
 * drive-letter/segment case after a realpath; before `pathKey` existed, the
 * `results` lookup in `transform` missed on exactly that difference and the
 * strip was silently skipped (CI: windows-latest, vite 5.4.21 lane). The key
 * must be the same for every spelling of one path.
 */

import { test, expect } from '@playwright/test';
import { pathKey } from '../lib/vite/paths';

test('pathKey: backslash and posix spellings of one relative path share a key', () => {
  expect(pathKey('src\\ids.ts')).toBe(pathKey('src/ids.ts'));
  expect(pathKey('src', 'ids.ts')).toBe(pathKey('src/ids.ts'));
});

test('pathKey: the key never contains a backslash and is idempotent', () => {
  const key = pathKey('src', 'ids.ts');
  expect(key).not.toContain('\\');
  expect(pathKey(key)).toBe(key);
});
