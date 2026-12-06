import { test, expect } from '@playwright/test';
import {
  testIdSelector,
  testIdPrefixSelector,
  testIdContainsSelector,
  testIdEndsWithSelector,
} from '../src/selectors';
import { sid, factory } from '../src/builder';
import { testIds } from '../src/strippable';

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
    expect(testIdSelector('a\x7fb')).toBe('[data-testid="a\\7f b"]');
    // Ordinary values are byte-identical to before.
    expect(testIdSelector('app-retry-w1')).toBe('[data-testid="app-retry-w1"]');
    expect(testIdPrefixSelector(factory('app-retry'))).toBe('[data-testid^="app-retry-"]');
  });

  test('U+0000 has no CSS spelling and is rejected explicitly instead of matching the wrong element', () => {
    // A `\00` hex escape decodes to U+FFFD per the CSS spec, so the old escape
    // produced a selector that matched the U+FFFD attribute, not the NUL one.
    // Every selector builder goes through quote, so every one throws.
    expect(() => testIdSelector('a\x00b')).toThrow(/U\+0000/);
    expect(() => testIdSelector('a\x00b', 'data-pw')).toThrow(/U\+0000/);
    expect(() => testIdPrefixSelector(factory('app\x00'))).toThrow(/U\+0000/);
    expect(() => testIdContainsSelector('x\x00')).toThrow(/U\+0000/);
    expect(() => testIdEndsWithSelector('\x00')).toThrow(/U\+0000/);
    expect(() => testIds.selector('a\x00b')).toThrow(/U\+0000/);
    // Other control characters still escape, and ordinary values are unchanged.
    expect(testIdSelector('a\nb')).toBe('[data-testid="a\\0a b"]');
    expect(testIdSelector('app-retry-w1')).toBe('[data-testid="app-retry-w1"]');
  });
});
