/**
 * Source-map sanitizing for the strict adapter (node-only).
 *
 * A strict build removes source text, so a published map must not return it:
 * `sourcesContent` is nulled, the `names` table is emptied, and the name
 * indices are dropped from `mappings` (a 5-field segment becomes 4 fields) so
 * the map stays decodable. The same pass covers a separate `.map` asset and an
 * inline `sourceMappingURL` payload, which hides the map in base64 where no
 * artifact scan can see it - it has to be decoded, cleaned and re-encoded.
 */

import { Buffer } from 'node:buffer';

export interface MapLike {
  sourcesContent?: (string | null)[];
  names?: string[];
  mappings?: string;
}

const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Decodes one Base64-VLQ segment into its signed fields. */
const decodeVlq = (segment: string): number[] => {
  const values: number[] = [];
  let index = 0;
  while (index < segment.length) {
    let result = 0;
    let shift = 0;
    let digit: number;
    do {
      digit = BASE64.indexOf(segment[index++] ?? '');
      if (digit < 0) throw new Error('invalid VLQ digit');
      result += (digit & 31) << shift;
      shift += 5;
    } while (digit & 32);
    values.push(result & 1 ? -(result >>> 1) : result >>> 1);
  }
  return values;
};

/** Encodes signed fields back into one Base64-VLQ segment. */
const encodeVlq = (values: readonly number[]): string => {
  let out = '';
  for (const value of values) {
    let vlq = value < 0 ? (-value << 1) | 1 : value << 1;
    do {
      let digit = vlq & 31;
      vlq >>>= 5;
      if (vlq > 0) digit |= 32;
      out += BASE64[digit];
    } while (vlq > 0);
  }
  return out;
};

/**
 * Drops the name index from every segment of `mappings`. The fields before it are
 * deltas of source, line and column, and the name index only affects the next
 * name index - which no longer exists - so the rest of the map stays decodable.
 * Returns undefined when the mappings cannot be parsed.
 */
export const stripNameIndices = (mappings: string): string | undefined => {
  try {
    return mappings
      .split(';')
      .map((line) =>
        line
          .split(',')
          .filter((segment) => segment.length > 0)
          .map((segment) => {
            const fields = decodeVlq(segment);
            return encodeVlq(fields.length >= 5 ? fields.slice(0, 4) : fields);
          })
          .join(','),
      )
      .join(';');
  } catch {
    return undefined;
  }
};

/** Nulls removed source text and identifier names. Returns true when it changed anything. */
export const applyMapSanitizing = (map: MapLike): boolean => {
  let changed = false;
  if (Array.isArray(map.sourcesContent) && map.sourcesContent.some((content) => content !== null)) {
    map.sourcesContent = map.sourcesContent.map(() => null);
    changed = true;
  }
  if (Array.isArray(map.names) && map.names.length > 0) {
    // Segment indices point into this table: emptying `names` alone leaves a map
    // that decoders reject (`names: []` next to 5-field segments). Rewrite the
    // mappings first, and fall back to an empty map rather than an invalid one.
    if (typeof map.mappings === 'string') {
      map.mappings = stripNameIndices(map.mappings) ?? '';
    }
    map.names = [];
    changed = true;
  }
  return changed;
};

/**
 * Rewrites every inline `sourceMappingURL` payload in `code`. An inline map
 * hides the removed source text in base64, where no artifact scan can see it,
 * and it is embedded in the script itself - so it has to be decoded, cleaned
 * and re-encoded.
 */
export const sanitizeInlineMaps = (code: string): string =>
  code.replace(
    /sourceMappingURL=data:application\/json;(charset=utf-8;)?base64,([A-Za-z0-9+/=]+)/g,
    (whole, charset: string | undefined, payload: string) => {
      let map: MapLike;
      try {
        map = JSON.parse(Buffer.from(payload, 'base64').toString('utf8')) as MapLike;
      } catch {
        return whole;
      }
      if (!applyMapSanitizing(map)) return whole;
      const encoded = Buffer.from(JSON.stringify(map), 'utf8').toString('base64');
      return `sourceMappingURL=data:application/json;${charset ?? ''}base64,${encoded}`;
    },
  );
