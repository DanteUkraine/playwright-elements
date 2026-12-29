/**
 * Unit tests for the shared stamp codec (`src/stamp.ts`) — the ONE encoding
 * the build adapters and the generated module will read. Browser checks run in
 * real Chromium: a selector must parse and match the exact attribute value even
 * for keys with separators, quotes, spaces and Unicode.
 *
 * The import is the BUILT module, not the source. `lib/stamp.js` is what ships
 * and what a consumer's bundle, the CLI and every adapter load, so it is what
 * the coverage gate measures; reading the source here left the shipped copy at
 * 63% with whole functions never executed outside a spawned process. The types
 * still come from the build's own declarations, so a change to the public shape
 * is a compile error in this file either way. `npm run build` before the suite
 * is already required by the adapter specs.
 */

import { test, expect, chromium, type Browser } from '@playwright/test';
import {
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
  findDuplicateStampValues,
  assertNoDuplicateStamps,
  type TestId,
} from '../lib/stamp';

test.describe('path grammar', () => {
  test('accepts dot-separated segments starting with a lowercase ASCII letter', () => {
    for (const path of ['watchlist.root', 'a', 'watchlist.row2', 'app.counter.button', 'x9.y']) {
      expect(validateStampPath(path)).toBeUndefined();
      expect(isStampPath(path)).toBe(true);
    }
  });

  test('rejects non-strings, empty, overlong and over-segmented paths', () => {
    expect(validateStampPath(42)).toMatch(/string literal/);
    expect(validateStampPath('')).toMatch(/empty/);
    expect(validateStampPath('a'.repeat(257))).toMatch(/longer than 256/);
    expect(validateStampPath(`${'a.'.repeat(32)}a`)).toMatch(/more than 32 segments/);
  });

  test('rejects empty segments, bad characters and bad starts', () => {
    expect(validateStampPath('a..b')).toMatch(/segment/);
    expect(validateStampPath('.a')).toMatch(/segment/);
    expect(validateStampPath('a.')).toMatch(/segment/);
    expect(validateStampPath('A.b')).toMatch(/lowercase ASCII/);
    expect(validateStampPath('a.B')).toMatch(/lowercase ASCII/); // every segment starts lowercase
    expect(validateStampPath('a.rowTitle')).toBeUndefined(); // uppercase allowed after the first letter
    expect(validateStampPath('a-b.c')).toMatch(/lowercase ASCII/);
    expect(validateStampPath('a.b_c')).toMatch(/lowercase ASCII/);
    expect(validateStampPath('a.1b')).toMatch(/lowercase ASCII/);
    expect(validateStampPath('a.b!')).toMatch(/lowercase ASCII/);
    expect(validateStampPath('a.юникод')).toMatch(/lowercase ASCII/);
    expect(validateStampPath(`a.${'b'.repeat(65)}`)).toMatch(/longer than 64/);
  });

  test('rejects object-unsafe reserved segments', () => {
    for (const segment of ['constructor', 'prototype', '__proto__']) {
      expect(STAMP_RESERVED_SEGMENTS.has(segment)).toBe(true);
      expect(validateStampPath(`watchlist.${segment}`)).toMatch(/reserved/);
    }
  });

  test('the reserved set refuses every mutator at runtime, not just in the type', () => {
    // `ReadonlySet` is erased: plain JavaScript, or a consumer that casts, sees
    // a mutable Set. Emptying it would let `constructor.__proto__` through the
    // registry, so the value has to defend itself.
    const writable = STAMP_RESERVED_SEGMENTS as Set<string>;
    expect(() => writable.add('watchlist')).toThrow(/read-only/);
    expect(() => writable.delete('constructor')).toThrow(/read-only/);
    expect(() => writable.clear()).toThrow(/read-only/);
    expect([...STAMP_RESERVED_SEGMENTS]).toEqual(['__proto__', 'constructor', 'prototype']);
    expect(STAMP_RESERVED_SEGMENTS instanceof Set).toBe(true);
  });

  test('isStampPath is the boolean form', () => {
    expect(isStampPath('ok.path')).toBe(true);
    expect(isStampPath('Nope')).toBe(false);
    expect(isStampPath(undefined)).toBe(false);
  });
});

test.describe('key validation', () => {
  test('accepts non-empty strings, rejects everything else', () => {
    expect(validateStampKey('AAPL')).toBeUndefined();
    expect(validateStampKey('a@b:1 "q" \\ юникод')).toBeUndefined();
    expect(validateStampKey('')).toMatch(/empty/);
    expect(validateStampKey('   ')).toMatch(/whitespace/);
    expect(validateStampKey(123)).toMatch(/must be a string, got number/);
    expect(validateStampKey(null)).toMatch(/got null/);
    expect(validateStampKey(['a'])).toMatch(/got array/);
    expect(validateStampKey(undefined)).toMatch(/got undefined/);
    expect(validateStampKey({})).toMatch(/got object/);
  });
});

test.describe('codec: static vs dynamic, unambiguous for any key', () => {
  test('static value is pe1.<path>, dynamic is pe1.<path>@<len>:<key>', () => {
    expect(encodeStampValue('watchlist.root')).toBe('pe1.watchlist.root');
    expect(encodeStampValue('watchlist.row', 'AAPL')).toBe('pe1.watchlist.row@4:AAPL');
    expect(STAMP_VALUE_PREFIX).toBe('pe1.');
    expect(STAMP_KEY_SEPARATOR).toBe('@');
  });

  test('distinguishes static from dynamic and any two (path, key) pairs', () => {
    const pairs = ['x', '4:x', 'x@4:', '@', ':', 'a:b', 'a@b', '"q"', ' q ', 'юникод', 'a\nb', '😀'.repeat(2)];
    const all = new Set([encodeStampValue('a.b'), ...pairs.map((k) => encodeStampValue('a.b', k)), ...pairs.map((k) => encodeStampValue('a.bc', k))]);
    expect(all.size).toBe(1 + pairs.length * 2);
    expect(encodeStampValue('a.b', 'x') === encodeStampValue('a.b')).toBe(false);
  });

  test('round-trips special keys: separators, quotes, spaces, unicode, emoji', () => {
    const keys = ['AAPL', 'a@b:1 "q" \\ юникод', 'with space', 'tab\there', '😀😀', '@', ':', '0:', '12:34', 'line\nbreak', "quo'te"];
    for (const key of keys) {
      const value = encodeStampValue('watchlist.row', key);
      expect(parseStampValue(value)).toEqual({ path: 'watchlist.row', key });
    }
  });

  test('parse rejects non-stamp values and malformed stamps', () => {
    expect(parseStampValue('watchlist-root')).toBeUndefined();
    expect(parseStampValue('pe2.watchlist.root')).toBeUndefined();
    expect(parseStampValue('pe1.')).toBeUndefined();
    expect(parseStampValue('pe1.Bad')).toBeUndefined();
    expect(parseStampValue('pe1.watchlist.root@')).toBeUndefined();
    expect(parseStampValue('pe1.watchlist.root@x:key')).toBeUndefined();
    expect(parseStampValue('pe1.watchlist.root@2:ab')).toEqual({ path: 'watchlist.root', key: 'ab' });
    expect(parseStampValue('pe1.watchlist.root@2:abc')).toBeUndefined();
    expect(parseStampValue('pe1.watchlist.root')).toEqual({ path: 'watchlist.root' });
  });

  test('encode throws a clear error on invalid path or key', () => {
    expect(() => encodeStampValue('Bad.Path')).toThrow(/invalid test ID path "Bad\.Path"/);
    expect(() => encodeStampValue('a.constructor')).toThrow(/reserved/);
    expect(() => encodeStampValue('ok.path', '')).toThrow(/invalid instance key .*empty string/);
    expect(() => encodeStampValue('ok.path', 5 as unknown as string)).toThrow(/must be a string, got number/);
  });
});

test.describe('typed factory and props', () => {
  test('stampId brands the value with the path as kind', () => {
    const id = stampId('watchlist.row', 'AAPL');
    expect(id).toBe('pe1.watchlist.row@4:AAPL');
    // compile-time brand check: assignable to TestId<'watchlist.row'> and string
    const typed: TestId<'watchlist.row'> = id;
    const asString: string = typed;
    expect(asString).toBe('pe1.watchlist.row@4:AAPL');
    // A plain string is not a TestId: the brand is a property of the type, so
    // `string extends TestId` must be false. Written as a type equality instead
    // of a suppressed assignment, because a suppression hides the day it stops
    // being true.
    type PlainStringIsNotATestId = string extends TestId<'watchlist.row'> ? false : true;
    const brandHolds: PlainStringIsNotATestId = true;
    expect(brandHolds).toBe(true);
  });

  test('stampId throws at runtime on empty or wrong-typed key (E2E guard)', () => {
    expect(() => stampId('watchlist.row', '')).toThrow(/empty string/);
    expect(() => stampId('watchlist.row', 7 as unknown as string)).toThrow(/must be a string/);
    expect(() => stampId('bad path')).toThrow(/invalid test ID path/);
  });

  test('stampProps spreads exactly the data-testid attribute', () => {
    expect(stampProps('watchlist.root')).toEqual({ 'data-testid': 'pe1.watchlist.root' });
    expect(stampProps('watchlist.row', 'AAPL')).toEqual({ 'data-testid': 'pe1.watchlist.row@4:AAPL' });
    expect(Object.keys(stampProps('watchlist.root'))).toEqual(['data-testid']);
    expect(() => stampProps('watchlist.row', '')).toThrow(/empty string/);
  });

  test('the reserved macro name is testIdProps', () => {
    expect(TEST_ID_MACRO_NAME).toBe('testIdProps');
  });
});

test.describe('selectors', () => {
  test('static selector matches one exact ID', () => {
    expect(stampSelector('watchlist.root')).toBe('[data-testid="pe1.watchlist.root"]');
  });

  test('exact selector encodes the same value the stamp set', () => {
    expect(stampExactSelector('watchlist.row', 'AAPL')).toBe('[data-testid="pe1.watchlist.row@4:AAPL"]');
    const special = 'a@b:1 "q" \\ юникод';
    expect(stampExactSelector('watchlist.row', special)).toBe(
      `[data-testid="${encodeStampValue('watchlist.row', special).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"]`,
    );
  });

  test('family selector covers the whole path family only', () => {
    expect(stampFamilySelector('watchlist.row')).toBe(
      '[data-testid="pe1.watchlist.row"], [data-testid^="pe1.watchlist.row@"]',
    );
    expect(() => stampFamilySelector('Bad')).toThrow(/invalid test ID path/);
  });
});

/** Minimal ParentNode stub: findDuplicateStamps only needs querySelectorAll + getAttribute. */
const domOf = (values: (string | null)[]): ParentNode =>
  ({
    querySelectorAll: () => values.map((value) => ({ getAttribute: () => value })),
  }) as unknown as ParentNode;

test.describe('DOM duplicate check', () => {
  test('detects a repeated static stamp and a repeated path+key, names the value', () => {
    const root = domOf([
      'pe1.watchlist.root',
      'pe1.watchlist.root',
      'pe1.watchlist.row@4:AAPL',
      'pe1.watchlist.row@4:AAPL',
      'pe1.watchlist.row@4:MSFT',
      'legacy-kebab-id',
      null,
    ]);
    expect(findDuplicateStamps(root)).toEqual([
      { value: 'pe1.watchlist.root', path: 'watchlist.root', key: undefined, count: 2 },
      { value: 'pe1.watchlist.row@4:AAPL', path: 'watchlist.row', key: 'AAPL', count: 2 },
    ]);
    expect(() => assertNoDuplicateStamps(root)).toThrow(/duplicate test ID stamp/);
    // Unconditional: each fragment has to appear in the thrown message, so a
    // message that stops naming the second value fails here rather than being
    // skipped because the throw happened elsewhere.
    expect(() => assertNoDuplicateStamps(root)).toThrow(/"pe1\.watchlist\.root" \(path "watchlist\.root"\) rendered 2 times/);
    expect(() => assertNoDuplicateStamps(root)).toThrow(
      /"pe1\.watchlist\.row@4:AAPL" \(path "watchlist\.row", key "AAPL"\) rendered 2 times/,
    );
  });

  test('passes when every stamp value is unique (same symbol in two lists needs list identity)', () => {
    const root = domOf(['pe1.watchlist.root', 'pe1.watchlist.row@9:tech/AAPL', 'pe1.watchlist.row@9:meme/AAPL']);
    expect(findDuplicateStamps(root)).toEqual([]);
    expect(() => assertNoDuplicateStamps(root)).not.toThrow();
  });

  test('selectors match special-character keys exactly in the browser', async () => {
    const page = await chromium.launch().then((b) => b.newPage());
    const special = 'a@b:1 "q" \\ юникод 😀';
    const value = encodeStampValue('watchlist.row', special);
    const exact = stampExactSelector('watchlist.row', special);
    const family = stampFamilySelector('watchlist.row');
    await page.setContent(
      `<li id="probe" data-testid="${value.replace(/"/g, '&quot;')}"></li>` +
        '<li data-testid="pe1.watchlist.row@4:AAPL"></li>' +
        '<span data-testid="pe1.watchlist.rowSymbol"></span>',
    );
    const exactMatches = await page.evaluate((sel) => document.querySelectorAll(sel).length, exact);
    expect(exactMatches).toBe(1);
    const matchedId = await page.evaluate((sel) => document.querySelector(sel)?.id ?? null, exact);
    expect(matchedId).toBe('probe');
    const familyMatches = await page.evaluate((sel) => document.querySelectorAll(sel).length, family);
    expect(familyMatches).toBe(2); // the special probe + AAPL, not rowSymbol
    await page.context().browser()?.close();
  });

  test('outside the browser a root must be passed explicitly', () => {
    expect(() => findDuplicateStamps()).toThrow(/pass a root explicitly/);
  });
});

test.describe('a passed key never degrades to the static stamp', () => {
  test('an explicit undefined throws in every entry point instead of emitting pe1.<path>', () => {
    // The bug this pins: `ids.watchlist.row(undefined)` returned the static
    // value, so a dynamic stamp silently rendered `pe1.watchlist.row` and the
    // registry factory disagreed with neither the DOM nor `exact(undefined)`.
    expect(() => stampId('watchlist.row', undefined as unknown as string)).toThrow(/must be a string, got undefined/);
    expect(() => encodeStampValue('watchlist.row', undefined as unknown as string)).toThrow(/dynamic stamp needs a key/);
    expect(() => stampProps('watchlist.row', undefined as unknown as string)).toThrow(/dynamic stamp needs a key/);
    expect(() => stampExactSelector('watchlist.row', undefined as unknown as string)).toThrow(/dynamic stamp needs a key/);
  });

  test('the static form keeps working and stays distinct from a keyed one', () => {
    expect(stampId('watchlist.row')).toBe('pe1.watchlist.row');
    expect(stampId('watchlist.row', 'AAPL')).toBe('pe1.watchlist.row@4:AAPL');
  });

  test('U+0000 is refused: no selector can address the value it would write', () => {
    expect(() => stampId('watchlist.row', 'a\u0000b')).toThrow(/U\+0000/);
    expect(() => encodeStampValue('watchlist.row', '\u0000')).toThrow(/U\+0000/);
    expect(() => stampExactSelector('watchlist.row', 'a\u0000b')).toThrow(/U\+0000/);
    // Everything else the codec supports still round-trips.
    expect(parseStampValue(stampId('watchlist.row', 'a\u0001b'))).toEqual({ path: 'watchlist.row', key: 'a\u0001b' });
  });
});

test.describe('findDuplicateStampValues: the DOM-free form Playwright can use', () => {
  test('reports repeated stamp values and ignores foreign values', () => {
    const duplicates = findDuplicateStampValues([
      'pe1.watchlist.row@4:AAPL',
      'pe1.watchlist.row@4:AAPL',
      'pe1.watchlist.root',
      'legacy-id',
      '',
    ]);
    expect(duplicates).toEqual([
      { value: 'pe1.watchlist.row@4:AAPL', path: 'watchlist.row', key: 'AAPL', count: 2 },
    ]);
  });

  test('agrees with the DOM scan on the same page', async () => {
    const browser: Browser = await chromium.launch();
    const page = await browser.newPage();
    await page.setContent(
      '<ul><li data-testid="pe1.watchlist.row@4:AAPL"></li><li data-testid="pe1.watchlist.row@4:AAPL"></li></ul>',
    );
    // The shape the docs recommend: a serializable callback reads the values,
    // the assertion runs in Node with the imported helper.
    const values = await page.$$eval('[data-testid]', (elements) => elements.map((element) => element.getAttribute('data-testid') ?? ''));
    expect(values).toHaveLength(2);
    expect(findDuplicateStampValues(values)).toEqual([
      { value: 'pe1.watchlist.row@4:AAPL', path: 'watchlist.row', key: 'AAPL', count: 2 },
    ]);
    await browser.close();
  });
});
