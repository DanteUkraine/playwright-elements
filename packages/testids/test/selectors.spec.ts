import { test, expect } from '@playwright/test';
import {
  testIdSelector,
  testIdPrefixSelector,
  testIdContainsSelector,
  testIdEndsWithSelector,
} from '../src/selectors';
import { sid, factory } from '../src/builder';

test.describe('Zero-dep string selectors (AC1)', () => {
  test('testIdSelector produces correct CSS', () => {
    expect(testIdSelector(sid('submit-button'))).toBe('[data-testid="submit-button"]');
  });

  test('testIdSelector accepts plain string (A7)', () => {
    expect(testIdSelector('submit-button')).toBe('[data-testid="submit-button"]');
  });

  test('testIdSelector with custom attr', () => {
    expect(testIdSelector(sid('submit'), 'data-pw')).toBe('[data-pw="submit"]');
  });

  test('testIdPrefixSelector produces correct CSS', () => {
    const btn = factory('btn');
    expect(testIdPrefixSelector(btn)).toBe('[data-testid^="btn-"]');
  });

  test('testIdPrefixSelector with custom attr', () => {
    const btn = factory('btn');
    expect(testIdPrefixSelector(btn, 'data-pw')).toBe('[data-pw^="btn-"]');
  });

  test('testIdPrefixSelector throws for empty prefix', () => {
    const bare = { ...factory('btn'), prefix: '' } as ReturnType<typeof factory>;
    expect(() => testIdPrefixSelector(bare)).toThrow('requires a non-empty prefix');
  });

  test('testIdContainsSelector produces correct CSS', () => {
    expect(testIdContainsSelector('user')).toBe('[data-testid*="user"]');
  });

  test('testIdContainsSelector with custom attr', () => {
    expect(testIdContainsSelector('user', 'data-pw')).toBe('[data-pw*="user"]');
  });

  test('testIdEndsWithSelector produces correct CSS', () => {
    expect(testIdEndsWithSelector('-button')).toBe('[data-testid$="-button"]');
  });

  test('testIdEndsWithSelector with custom attr', () => {
    expect(testIdEndsWithSelector('-button', 'data-pw')).toBe('[data-pw$="-button"]');
  });

  test('selectors escape special characters', () => {
    expect(testIdSelector('id"with"quotes')).toBe('[data-testid="id\\"with\\"quotes"]');
    expect(testIdSelector('back\\slash')).toBe('[data-testid="back\\\\slash"]');
  });

  test('selectors escape control characters as CSS hex escapes (a raw newline is a SyntaxError in querySelector)', () => {
    // The ID bytes never change - only their CSS spelling - so the selector
    // still matches the exact attribute value in every engine.
    expect(testIdSelector('a\nb')).toBe('[data-testid="a\\0a b"]');
    expect(testIdSelector('a\rb')).toBe('[data-testid="a\\0d b"]');
    expect(testIdSelector('a\tb')).toBe('[data-testid="a\\09 b"]');
    expect(testIdSelector('a\fb')).toBe('[data-testid="a\\0c b"]');
    expect(testIdSelector('a\x00b')).toBe('[data-testid="a\\00 b"]');
    expect(testIdSelector('a\x7fb')).toBe('[data-testid="a\\7f b"]');
    // Ordinary values are byte-identical to before.
    expect(testIdSelector('app-retry-w1')).toBe('[data-testid="app-retry-w1"]');
    expect(testIdPrefixSelector(factory('app-retry'))).toBe('[data-testid^="app-retry-"]');
  });
});
