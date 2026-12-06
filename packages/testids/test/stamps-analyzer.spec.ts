/**
 * Cross-stamp validation of the macro analyzer: one semantic path has exactly
 * one declaration site, and a leaf cannot also be a branch of another stamp.
 * The CLI exercises both through `generate --macro`; these in-process cases
 * keep the analyzer itself covered when the child-process dumps are partial.
 */

import { test, expect } from '@playwright/test';
import { validateStamps, type StampRecord } from '../lib/cli/stamps';

const stamp = (path: string, location: string): StampRecord => ({ path, dynamic: false, location });

test('a duplicated path reports the second site and both locations', () => {
  const diagnostics = validateStamps([stamp('watchlist.root', 'src/A.tsx:1:1'), stamp('watchlist.root', 'src/B.tsx:2:2')]);
  expect(diagnostics).toHaveLength(1);
  expect(diagnostics[0].code).toBe('DUPLICATE_PATH');
  expect(diagnostics[0].location).toContain('src/B.tsx');
  expect(diagnostics[0].related).toContain('src/A.tsx');
});

test('a leaf and a branch of the same path are refused in both declaration orders', () => {
  const branchFirst = validateStamps([stamp('watchlist', 'src/A.tsx:1:1'), stamp('watchlist.root', 'src/B.tsx:2:2')]);
  expect(branchFirst.map((diagnostic) => diagnostic.code)).toContain('LEAF_AND_GROUP');
  expect(branchFirst[0].related).toContain('src/A.tsx');
  const leafFirst = validateStamps([stamp('watchlist.root', 'src/B.tsx:2:2'), stamp('watchlist', 'src/A.tsx:1:1')]);
  expect(leafFirst.map((diagnostic) => diagnostic.code)).toContain('LEAF_AND_GROUP');
  expect(leafFirst[0].related).toContain('src/A.tsx');
});

test('unique paths produce no diagnostics', () => {
  expect(validateStamps([stamp('watchlist.root', 'src/A.tsx:1:1'), stamp('watchlist.row', 'src/B.tsx:2:2')])).toEqual([]);
});
