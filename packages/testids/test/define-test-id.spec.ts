import { test, expect } from '@playwright/test';
import { defineTestId, testIdPathToValue, testIdProps, testIdValue, type TestId, type IdFactory } from '../src/builder';
import { defineTestIdScope, isTestIdScope } from '../src/registry';

test.describe('testIdPathToValue (deterministic kebab-case)', () => {
  test('camelCase segments', () => {
    expect(testIdPathToValue('weather.locationName')).toBe('weather-location-name');
    expect(testIdPathToValue('marketWatchlist.row')).toBe('market-watchlist-row');
  });

  test('acronym runs and digits', () => {
    expect(testIdPathToValue('cryptoAPI.row')).toBe('crypto-api-row');
    expect(testIdPathToValue('HTTPRequest.x')).toBe('http-request-x');
    expect(testIdPathToValue('range24h.a')).toBe('range24h-a');
    expect(testIdPathToValue('h3.title')).toBe('h3-title');
  });

  test('non-alphanumeric runs collapse to a single hyphen; unicode letters survive', () => {
    expect(testIdPathToValue('a__b.c')).toBe('a-b-c');
    expect(testIdPathToValue('café.menu')).toBe('café-menu');
  });
});

test.describe('defineTestId runtime', () => {
  test('static by default: value is kebab of path, brand is the path', () => {
    const locationId = defineTestId('weather.locationName');
    expect(locationId).toBe('weather-location-name');
    const typed: TestId<'weather.locationName'> = locationId;
    expect(typed).toBe('weather-location-name');
  });

  test('explicit value for static', () => {
    expect(defineTestId('legacy.key', { value: 'old-key' })).toBe('old-key');
  });

  test('factory: prefix defaults to kebab of path; call joins with -; exposes .prefix', () => {
    const retryId = defineTestId('weather.retry', { type: 'factory' });
    expect(retryId.prefix).toBe('weather-retry');
    expect(retryId('w1')).toBe('weather-retry-w1');
    const typed: IdFactory<'weather.retry'> = retryId;
    expect(typed(1)).toBe('weather-retry-1');
  });

  test('factory with explicit prefix', () => {
    const row = defineTestId('marketWatchlist.row', { type: 'factory', prefix: 'market-watchlist-row', kind: 'market-watchlist.row' });
    expect(row.prefix).toBe('market-watchlist-row');
    expect(row('msft')).toBe('market-watchlist-row-msft');
  });

  test('bare: empty prefix, exact key, bare(0) === "0"', () => {
    const raw = defineTestId('raw.entity', { type: 'bare' });
    expect(raw.prefix).toBe('');
    expect(raw(0)).toBe('0');
    expect(raw('abc')).toBe('abc');
  });

  test('scalar key semantics: 1 and "1" serialize identically for a plain factory', () => {
    const f = defineTestId('x.y', { type: 'factory' });
    expect(f(1)).toBe(f('1'));
  });

  test('works with testIdProps / testIdValue', () => {
    expect(testIdProps(defineTestId('weather.locationName'))).toEqual({ 'data-testid': 'weather-location-name' });
    expect(testIdValue(defineTestId('weather.retry', { type: 'factory' })('w1'))).toBe('weather-retry-w1');
  });

  test('invalid path throws', () => {
    expect(() => defineTestId('')).toThrow();
  });
});

test.describe('defineTestId type-level contract', () => {
  test('brand mismatch is a compile error; plain string is rejected', () => {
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

  test('kind overrides the brand; kindMode generic keeps TestId<string>', () => {
    const branded = defineTestId('marketWatchlist.row', { type: 'factory', prefix: 'market-watchlist-row', kind: 'market-watchlist.row' });
    const b: IdFactory<'market-watchlist.row'> = branded;
    // @ts-expect-error path brand does not match the explicit kind
    const notPath: IdFactory<'marketWatchlist.row'> = branded;
    const generic = defineTestId('any.thing', { type: 'static', kindMode: 'generic' });
    const g: TestId<string> = generic;
    expect(b('a')).toBe('market-watchlist-row-a');
    expect(notPath('a')).toBe('market-watchlist-row-a');
    expect(g).toBe('any-thing');
  });
});

test.describe('isTestIdScope', () => {
  test('accepts a marker built by defineTestIdScope', () => {
    const scope = defineTestIdScope({ name: 'heroLocation', parent: 'app.hero', target: 'app.location' });
    expect(isTestIdScope(scope)).toBe(true);
  });

  test('rejects values that only look like a scope', () => {
    expect(isTestIdScope({ name: 'heroLocation', parent: ['app', 'hero'], target: ['app', 'location'] })).toBe(false);
    expect(isTestIdScope('pe/testids/scope')).toBe(false);
    expect(isTestIdScope(null)).toBe(false);
    expect(isTestIdScope(undefined)).toBe(false);
  });
});
