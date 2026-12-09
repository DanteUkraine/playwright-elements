/**
 * defineTestId type-level contract tests (runtime runner + expectTypeOf).
 *
 * Covers: brand defaults to the path, explicit kind overrides it,
 * kindMode 'generic' keeps TestId<string>, kind/kindMode exclusivity,
 * nominal mismatch between brands, plain string rejection, factory vs
 * static shapes, and structural brand compatibility with the standalone
 * package types.
 */

import { expectTypeOf } from 'expect-type';
import { test, expect } from '../../src/playwright.test.fixtures';
import {
  defineTestId,
  testIdPathToValue,
  testIdProps,
  type TestId,
  type IdFactory,
} from '../../src';
import { defineTestId as standaloneDefineTestId, type TestId as StandaloneTestId } from '@playwright-elements/testids';

test.describe('defineTestId typing', () => {
  test('static: brand defaults to the path, value is kebab-case', () => {
    const locationId = defineTestId('weather.locationName');
    expectTypeOf(locationId).toMatchTypeOf<TestId<'weather.locationName'>>();
    expectTypeOf(locationId).not.toMatchTypeOf<TestId<string>>();
    expect(locationId).toBe('weather-location-name');
    expectTypeOf(testIdPathToValue('marketWatchlist.row')).toEqualTypeOf<'market-watchlist-row'>();
  });

  test('factory: IdFactory<K> with prefix; bare: empty prefix factory', () => {
    const retryId = defineTestId('weather.retry', { type: 'factory' });
    expectTypeOf(retryId).toMatchTypeOf<IdFactory<'weather.retry'>>();
    expectTypeOf(retryId.prefix).toEqualTypeOf<string>();
    expect(retryId('w1')).toBe('weather-retry-w1');
    const raw = defineTestId('raw.entity', { type: 'bare' });
    expectTypeOf(raw).toMatchTypeOf<IdFactory<'raw.entity'>>();
    expect(raw(0)).toBe('0');
  });

  test('explicit kind overrides the brand; kind and kindMode are mutually exclusive', () => {
    const row = defineTestId('marketWatchlist.row', {
      type: 'factory',
      prefix: 'market-watchlist-row',
      kind: 'market-watchlist.row',
    });
    expectTypeOf(row).toMatchTypeOf<IdFactory<'market-watchlist.row'>>();
    expectTypeOf(row).not.toMatchTypeOf<IdFactory<'marketWatchlist.row'>>();

    // @ts-expect-error kind and kindMode cannot be combined
    defineTestId('x.y', { kind: 'x.y', kindMode: 'generic' });

    const generic = defineTestId('any.thing', { kindMode: 'generic' });
    expectTypeOf(generic).toMatchTypeOf<TestId<string>>();
    expectTypeOf(generic).not.toMatchTypeOf<TestId<'any.thing'>>();

    const stringKind = defineTestId('legacy.key', { kind: 'string' });
    expectTypeOf(stringKind).toMatchTypeOf<TestId<'string'>>();
  });

  test('nominal mismatch and plain string are rejected where a branded ID is expected', () => {
    const hero = defineTestId('weather.hero', { type: 'factory' });
    const heroId: TestId<'weather.hero'> = hero('w1');
    // @ts-expect-error a different brand cannot replace the hero ID
    const wrong: TestId<'weather.hero'> = defineTestId('weather.retry', { type: 'factory' })('w1');
    // @ts-expect-error plain string is not a TestId
    const plain: TestId<'weather.hero'> = 'weather-hero-w1';
    expect(heroId).toBe('weather-hero-w1');
    expect(wrong).toBe('weather-retry-w1');
    expect(plain).toBe('weather-hero-w1');
  });

  test('structural brand is compatible with the standalone package copy', () => {
    const fromRoot = defineTestId('weather.hero', { type: 'factory' })('w1');
    const fromStandalone: StandaloneTestId<'weather.hero'> = standaloneDefineTestId('weather.hero', { type: 'factory' })('w1');
    expectTypeOf(fromRoot).toMatchTypeOf<StandaloneTestId<'weather.hero'>>();
    expect(fromRoot).toBe(fromStandalone);
    // usable with testIdProps from the root package
    expect(testIdProps(fromRoot)).toEqual({ 'data-testid': 'weather-hero-w1' });
  });
});
