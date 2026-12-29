/**
 * Source-map sanitizing, as a unit.
 *
 * A strict build removes source text, so every map it publishes must not carry
 * it back: `sourcesContent` is nulled, `names` is emptied, and the name indices
 * are dropped from `mappings` so the map stays decodable. The dangerous half is
 * the inline `sourceMappingURL` payload - the removed source sits in base64
 * inside the script, where no artifact scan can see it.
 *
 * The Base64-VLQ codec these rules depend on is private, so every case here
 * goes through the three exported entry points with hand-built segments: a
 * 5-field segment must lose its fifth field and stay decodable, a value that
 * spans several digits must survive the round trip, and a payload that is not a
 * map must be left exactly as written rather than dropped.
 */

import { test, expect } from '@playwright/test';
import { Buffer } from 'node:buffer';
import { applyMapSanitizing, sanitizeInlineMaps, stripNameIndices, type MapLike } from '../src/vite/maps';

/**
 * A segment per field count, hand-encoded against the package's own Base64
 * alphabet: `A` is 0, `C` is 1, `D` is -1, and a value of 32 needs two digits
 * (`gC`), which is the continuation branch of the codec.
 */
const ZERO4 = 'AAAA';
const ZERO4_NAME1 = 'AAAAC';
const ZERO4_NAME32 = 'AAAAgC';
const MINUS1 = 'D';

const dirtyMap = (): MapLike => ({
  sourcesContent: ['const secret = 1;'],
  names: ['secret'],
  mappings: ZERO4_NAME1,
});

const base64Of = (value: unknown): string => Buffer.from(JSON.stringify(value), 'utf8').toString('base64');

const inlineCode = (payload: string, charset = ''): string =>
  `//# sourceMappingURL=data:application/json;${charset}base64,${payload}`;

/** The map carried by the first inline `sourceMappingURL` in `code`. */
const inlineMapOf = (code: string): MapLike => {
  const match = /base64,([A-Za-z0-9+/=]+)/.exec(code);
  return JSON.parse(Buffer.from(match?.[1] ?? '', 'base64').toString('utf8')) as MapLike;
};

const inlineMapCount = (code: string): number => (code.match(/sourceMappingURL=data:application\/json;/g) ?? []).length;

// ---------------------------------------------------------------------------
// stripNameIndices
// ---------------------------------------------------------------------------

test.describe('stripNameIndices drops the name index and keeps the map decodable', () => {
  test('a five-field segment loses its fifth field', () => {
    expect(stripNameIndices(ZERO4_NAME1)).toBe(ZERO4);
    expect(stripNameIndices(`${ZERO4_NAME1};${ZERO4_NAME1}`)).toBe(`${ZERO4};${ZERO4}`);
    expect(stripNameIndices(`${ZERO4_NAME1},${ZERO4_NAME1}`)).toBe(`${ZERO4},${ZERO4}`);
  });

  test('a name index that spans several digits is dropped whole', () => {
    // 32 encodes as two characters; slicing the fields must not slice the digits.
    expect(stripNameIndices(ZERO4_NAME32)).toBe(ZERO4);
  });

  test('a segment with no name index is kept, negatives included', () => {
    expect(stripNameIndices(ZERO4)).toBe(ZERO4);
    expect(stripNameIndices(MINUS1)).toBe(MINUS1);
    expect(stripNameIndices('gC')).toBe('gC');
  });

  test('empty segments are dropped, not carried into the mapping', () => {
    expect(stripNameIndices(`${ZERO4_NAME1},,${ZERO4_NAME1}`)).toBe(`${ZERO4},${ZERO4}`);
    expect(stripNameIndices('')).toBe('');
    expect(stripNameIndices(';')).toBe(';');
  });

  test('a segment that is not Base64-VLQ is answered with undefined', () => {
    // The caller turns this into an empty mapping rather than an invalid one.
    expect(stripNameIndices('A!A')).toBeUndefined();
    expect(stripNameIndices(`${ZERO4} !`)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// applyMapSanitizing
// ---------------------------------------------------------------------------

test.describe('applyMapSanitizing removes what a build must not publish', () => {
  test('source text and names are removed, and the mappings are rewritten first', () => {
    const map = dirtyMap();
    expect(applyMapSanitizing(map)).toBe(true);
    expect(map).toEqual({ sourcesContent: [null], names: [], mappings: ZERO4 });
  });

  test('a map with nothing to remove is not touched and reports no change', () => {
    const clean: MapLike = { sourcesContent: [null], names: [], mappings: ZERO4 };
    expect(applyMapSanitizing(clean)).toBe(false);
    expect(clean).toEqual({ sourcesContent: [null], names: [], mappings: ZERO4 });
  });

  test('an unparseable mapping becomes an empty one rather than an invalid map', () => {
    // `names: []` next to 5-field segments is a map decoders reject, so the
    // fallback is an empty mapping, not a kept one.
    const map: MapLike = { names: ['secret'], mappings: 'A!A' };
    expect(applyMapSanitizing(map)).toBe(true);
    expect(map).toEqual({ names: [], mappings: '' });
  });

  test('a names table without mappings is emptied on its own', () => {
    const map: MapLike = { names: ['secret'] };
    expect(applyMapSanitizing(map)).toBe(true);
    expect(map).toEqual({ names: [] });
  });

  test('an absent or empty sourcesContent is not a change', () => {
    const map: MapLike = { sourcesContent: [] };
    expect(applyMapSanitizing(map)).toBe(false);
    expect(map).toEqual({ sourcesContent: [] });
  });
});

// ---------------------------------------------------------------------------
// sanitizeInlineMaps
// ---------------------------------------------------------------------------

test.describe('sanitizeInlineMaps cleans the payload hidden in the script', () => {
  test('an inline map is decoded, cleaned and re-encoded', () => {
    const payload = base64Of(dirtyMap());
    const code = inlineCode(payload);
    const out = sanitizeInlineMaps(code);
    expect(out).not.toBe(code);
    expect(inlineMapOf(out)).toEqual({ sourcesContent: [null], names: [], mappings: ZERO4 });
  });

  test('the charset parameter survives the rewrite', () => {
    const code = inlineCode(base64Of(dirtyMap()), 'charset=utf-8;');
    const out = sanitizeInlineMaps(code);
    expect(out).toContain('data:application/json;charset=utf-8;base64,');
    expect(inlineMapOf(out)).toEqual({ sourcesContent: [null], names: [], mappings: ZERO4 });
  });

  test('a payload that is not a JSON map is left exactly as written', () => {
    const payload = Buffer.from('not a map at all', 'utf8').toString('base64');
    expect(sanitizeInlineMaps(inlineCode(payload))).toBe(inlineCode(payload));
  });

  test('a map that carries nothing to remove is left exactly as written', () => {
    const payload = base64Of({ sourcesContent: [null], names: [], mappings: ZERO4 });
    expect(sanitizeInlineMaps(inlineCode(payload))).toBe(inlineCode(payload));
  });

  test('every inline map in the code is rewritten, not only the first', () => {
    const payload = base64Of(dirtyMap());
    const code = `${inlineCode(payload)}\nconst x = 1;\n${inlineCode(payload)}\n`;
    const out = sanitizeInlineMaps(code);
    expect(inlineMapCount(out)).toBe(2);
    expect(inlineMapOf(out)).toEqual({ sourcesContent: [null], names: [], mappings: ZERO4 });
  });

  test('code with no inline map is returned unchanged', () => {
    const code = 'const x = 1;\n//# sourceMappingURL=out.js.map\n';
    expect(sanitizeInlineMaps(code)).toBe(code);
  });
});
