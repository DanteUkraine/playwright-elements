/**
 * JSX stamp runtime + shared codec (browser-safe, zero-dependency).
 *
 * Macro mode of `@playwright-elements/testids` makes the JSX stamp the single
 * source of test ID declaration:
 *
 * ```tsx
 * <section {...testIdProps("watchlist.root")} />
 * <li {...testIdProps("watchlist.row", rowKey)}>{title}</li>
 * ```
 *
 * `testIdProps` is a reserved macro name: the product enables it once with the
 * build adapter (`testIdsPlugin()`) and declares it once for the editor/tsc
 * (`/// <reference types="@playwright-elements/testids/macro" />`). Components
 * carry no test-ID imports. The adapters (`/vite`, `/esbuild`) and the ambient
 * declaration (`/macro`) are separate entry points; this module is the runtime
 * they rewrite to — `stampProps` in dev/E2E, nothing in production.
 *
 * This module holds the ONE encoding used by the JSX stamp, the generated
 * registry factories and the selectors, so the value in the browser, the
 * `TestId` in a test and the CSS selector are byte-identical.
 *
 * Value format (documented, version `pe1`):
 * - static:  `pe1.<path>`                        e.g. `pe1.watchlist.root`
 * - dynamic: `pe1.<path>@<len>:<key>`            e.g. `pe1.watchlist.row@4:AAPL`
 *
 * `<path>` obeys the stamp path grammar (segments of ASCII letters/digits
 * starting with a lowercase letter, dot-separated, no reserved names), so it
 * never contains `@` or `:`. `<len>` is the key length in UTF-16 code units,
 * which makes the split unambiguous for ANY key — separators, quotes, spaces
 * and Unicode included — and distinguishes static from dynamic values and any
 * two distinct (path, key) pairs. Random suffixes, render indices and code
 * positions are not part of the format.
 *
 * This module is safe to import in the browser: it loads no Node.js API, no
 * TypeScript and no bundler code.
 *
 * @packageDocumentation
 */

import { DEFAULT_TEST_ID_ATTRIBUTE } from './attribute';

/** A CSS attribute value in double quotes (the only place this module needs it). */
const cssQuote = (value: string): string => `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

/**
 * Branded string type for `data-testid` values, the type `/stamp` produces.
 *
 * A structural string brand (`"pe/testids"`) and not a `unique symbol`: two
 * installed copies of this package have to produce interoperable types, and a
 * symbol would make them mutually unassignable - a realistic outcome once two
 * packages depend on this one through different versions.
 *
 * `Kind` is optional (it defaults to `string`) and groups IDs for the editor
 * only: `TestId<'button'>` is assignable to `TestId<string>`, not the other way
 * round.
 *
 * Plain strings are still rejected: `string` lacks `__testIdBrand`.
 *
 * @example
 * ```typescript
 * type HeaderId = TestId<'board.header'>
 * const header: HeaderId = ids.board.header
 * ```
 */
export type TestId<Kind extends string = string> = string & {
  readonly __testIdBrand: 'pe/testids';
  readonly __kind: Kind;
};

/** The reserved macro name recognized in JSX spread position. */
export const TEST_ID_MACRO_NAME = 'testIdProps';

/** Value format version prefix of every stamp value. */
export const STAMP_VALUE_PREFIX = 'pe1.';

/** Dynamic/staging separator between path and the length-prefixed key. */
export const STAMP_KEY_SEPARATOR = '@';

/**
 * A `Set` whose surface is read-only because its mutators throw, not because
 * the type hides them: `ReadonlySet` is erased at runtime, and a consumer that
 * reaches this value through `any` or plain JavaScript would otherwise empty
 * the guard the registry relies on.
 */
class ReservedSegments extends Set<string> {
  constructor(values: readonly string[]) {
    super();
    for (const value of values) Set.prototype.add.call(this, value);
  }

  override add(): this {
    throw new TypeError('STAMP_RESERVED_SEGMENTS is read-only');
  }

  override delete(): boolean {
    throw new TypeError('STAMP_RESERVED_SEGMENTS is read-only');
  }

  override clear(): void {
    throw new TypeError('STAMP_RESERVED_SEGMENTS is read-only');
  }
}

/**
 * Path segments that are unsafe when the generated registry builds nested
 * objects from path segments (`constructor`, `prototype`, `__proto__`).
 */
export const STAMP_RESERVED_SEGMENTS: ReadonlySet<string> = new ReservedSegments([
  '__proto__',
  'constructor',
  'prototype',
]);

const SEGMENT_RE = /^[a-z][a-zA-Z0-9]*$/;
const MAX_SEGMENTS = 32;
const MAX_PATH_LENGTH = 256;
const MAX_SEGMENT_LENGTH = 64;

/**
 * Validates a stamp path (`watchlist.row`). Returns `undefined` when valid,
 * otherwise a human-readable reason. Rules: dot-separated segments, each
 * starting with a lowercase ASCII letter followed by ASCII letters/digits; no
 * empty segments; no reserved (object-unsafe) segment names; bounded length.
 */
export function validateStampPath(path: unknown): string | undefined {
  if (typeof path !== 'string') return 'must be a string literal';
  if (path === '') return 'must not be empty';
  if (path.length > MAX_PATH_LENGTH) return `is longer than ${MAX_PATH_LENGTH} characters`;
  const segments = path.split('.');
  if (segments.length > MAX_SEGMENTS) return `has more than ${MAX_SEGMENTS} segments`;
  for (const segment of segments) {
    if (segment.length > MAX_SEGMENT_LENGTH) return `has a segment longer than ${MAX_SEGMENT_LENGTH} characters`;
    if (STAMP_RESERVED_SEGMENTS.has(segment)) {
      return `segment ${JSON.stringify(segment)} is reserved (unsafe for building objects)`;
    }
    if (!SEGMENT_RE.test(segment)) {
      return `segment ${JSON.stringify(segment)} must start with a lowercase ASCII letter and contain only ASCII letters and digits (empty segments are not allowed)`;
    }
  }
  return undefined;
}

/** True when `path` is a valid stamp path. */
export function isStampPath(path: unknown): path is string {
  return typeof path === 'string' && validateStampPath(path) === undefined;
}

/**
 * Validates a runtime instance key. Returns `undefined` when valid, otherwise a
 * human-readable reason. A key must be a non-empty, non-whitespace-only string
 * and must not contain U+0000, which has no CSS spelling (`\00` decodes to
 * U+FFFD), so no selector could ever address the value the stamp wrote.
 */
export function validateStampKey(key: unknown): string | undefined {
  if (typeof key !== 'string') {
    return key === undefined
      ? 'must be a string, got undefined: a dynamic stamp needs a key — call the one-argument static form for a static stamp'
      : `must be a string, got ${key === null ? 'null' : Array.isArray(key) ? 'array' : typeof key}`;
  }
  if (key === '') return 'must not be an empty string';
  if (key.trim() === '') return 'must not be whitespace-only';
  if (key.includes('\u0000')) return 'must not contain U+0000 (no CSS selector can address it)';
  return undefined;
}

/**
 * The optional key argument as a tuple: absent (`[]`) for a static stamp,
 * exactly one string (`[key]`) for a dynamic one. A tuple rather than
 * `key?: string` on purpose — `encodeStampValue('a.b', undefined)` must not
 * silently degrade to the static value; the caller has to omit the argument.
 */
export type StampKeyArgument = [] | [key: string];

/**
 * Encodes one stamp into its `data-testid` value. This is the single codec:
 * the E2E/dev build transform, the generated registry factories and the
 * selectors all call it, so every lane produces the same bytes.
 *
 * @throws Error with a clear message on an invalid path or key — including an
 * empty string, U+0000, or a `undefined` key passed explicitly (a dynamic
 * stamp never degrades to the static value).
 */
export function encodeStampValue(path: string, ...keyArgument: StampKeyArgument): string {
  const pathError = validateStampPath(path);
  if (pathError) {
    throw new Error(`[playwright-elements/testids] invalid test ID path ${JSON.stringify(path)}: ${pathError}`);
  }
  if (keyArgument.length === 0) return `${STAMP_VALUE_PREFIX}${path}`;
  const key = keyArgument[0];
  const keyError = validateStampKey(key);
  if (keyError) {
    throw new Error(
      `[playwright-elements/testids] invalid instance key for test ID path ${JSON.stringify(path)}: ${keyError}`,
    );
  }
  // `<len>` counts UTF-16 code units, which makes the key self-delimiting for
  // any content (separators, quotes, spaces, Unicode).
  return `${STAMP_VALUE_PREFIX}${path}${STAMP_KEY_SEPARATOR}${key.length}:${key}`;
}

/** A parsed stamp value: its semantic path and, for dynamic stamps, the key. */
export interface ParsedStamp {
  readonly path: string;
  readonly key?: string;
}

/**
 * Parses a `data-testid` value back into path (+ key). Returns `undefined` for
 * values that are not stamp values (legacy IDs, foreign attributes).
 */
export function parseStampValue(value: string): ParsedStamp | undefined {
  if (!value.startsWith(STAMP_VALUE_PREFIX)) return undefined;
  const rest = value.slice(STAMP_VALUE_PREFIX.length);
  const at = rest.indexOf(STAMP_KEY_SEPARATOR);
  if (at < 0) {
    return validateStampPath(rest) === undefined ? { path: rest } : undefined;
  }
  const path = rest.slice(0, at);
  if (validateStampPath(path) !== undefined) return undefined;
  const colon = rest.indexOf(':', at + 1);
  if (colon < 0) return undefined;
  const lenText = rest.slice(at + 1, colon);
  if (!/^\d+$/.test(lenText)) return undefined;
  const key = rest.slice(colon + 1);
  if (key.length !== Number(lenText)) return undefined;
  return { path, key };
}

/**
 * The typed ID of one stamp. `ids.watchlist.root` is `stampId('watchlist.root')`
 * with type `TestId<'watchlist.root'>`; `ids.watchlist.row('AAPL')` calls
 * `stampId('watchlist.row', 'AAPL')`. The brand keeps a plain string (or an ID
 * of another kind) out of `TestId<'watchlist.row'>`; the factory signature
 * `(key: string)` rejects numeric keys at compile time.
 *
 * @throws Error on an invalid path or key (also at runtime, e.g. empty string
 * or a dynamic factory called with `undefined`).
 */
export function stampId<P extends string>(path: P, ...keyArgument: StampKeyArgument): TestId<P> {
  return encodeStampValue(path, ...keyArgument) as TestId<P>;
}

/**
 * Runtime behind the reserved `testIdProps` macro in dev/E2E builds: the build
 * plugin rewrites `{...testIdProps("watchlist.row", key)}` to
 * `{...stampProps("watchlist.row", key)}`, which spreads exactly one attribute.
 *
 * @throws Error on an invalid path or key that actually reached the runtime.
 */
export function stampProps(path: string, ...keyArgument: StampKeyArgument): Record<string, string> {
  return { [DEFAULT_TEST_ID_ATTRIBUTE]: encodeStampValue(path, ...keyArgument) };
}

/** CSS selector matching exactly the static stamp of `path` (one precise ID). */
export function stampSelector(path: string): string {
  return `[${DEFAULT_TEST_ID_ATTRIBUTE}=${cssQuote(encodeStampValue(path))}]`;
}

/**
 * CSS selector matching exactly the dynamic instance `path` + `key` — the same
 * value the JSX stamp set in the DOM.
 */
export function stampExactSelector(path: string, key: string): string {
  return `[${DEFAULT_TEST_ID_ATTRIBUTE}=${cssQuote(encodeStampValue(path, key))}]`;
}

/**
 * CSS selector matching only the family of `path` (every rendered instance,
 * static or keyed) and no similar path: the exact value, or the
 * `pe1.<path>@` prefix — `@` cannot occur inside a path, and a child path
 * would continue with `.`, so `watchlist.row2` / `watchlist.row.title` never
 * match `watchlist.row`'s family.
 */
export function stampFamilySelector(path: string): string {
  const value = encodeStampValue(path);
  const attr = DEFAULT_TEST_ID_ATTRIBUTE;
  return `[${attr}=${cssQuote(value)}], [${attr}^=${cssQuote(`${value}${STAMP_KEY_SEPARATOR}`)}]`;
}

/** One duplicated stamp found in a rendered DOM tree. */
export interface StampDuplicate {
  /** The full encoded `data-testid` value that appears more than once. */
  readonly value: string;
  /** Semantic path of the duplicated stamp. */
  readonly path: string;
  /** Instance key, present for dynamic stamps. */
  readonly key?: string;
  /** How many elements carry this value. */
  readonly count: number;
}

/**
 * Finds duplicated stamp values in a rendered DOM tree: a repeated static
 * stamp, or a repeated (path, key) pair — both are the same encoded value
 * appearing on more than one element within the checked root.
 *
 * Limits: the check reads the given root (default `document`) with one
 * `querySelectorAll`; it does NOT pierce shadow DOM or iframe boundaries —
 * pass each shadow root / iframe document explicitly to cover them.
 *
 * The static CLI/build checks guarantee path uniqueness in code; this DOM
 * check covers the instances actually rendered on the checked page.
 */
export function findDuplicateStamps(root?: ParentNode): StampDuplicate[] {
  const scope: ParentNode | undefined =
    root ?? (typeof document !== 'undefined' ? (document as ParentNode) : undefined);
  if (!scope) {
    throw new Error(
      '[playwright-elements/testids] findDuplicateStamps runs in a DOM context by default; outside the browser pass a root explicitly, or use findDuplicateStampValues',
    );
  }
  const attr = DEFAULT_TEST_ID_ATTRIBUTE;
  const values: string[] = [];
  for (const element of Array.from(scope.querySelectorAll(`[${attr}]`))) {
    const value = element.getAttribute(attr);
    if (value) values.push(value);
  }
  return findDuplicateStampValues(values);
}

/**
 * The DOM-free half of `findDuplicateStamps`: takes the stamp values themselves
 * and reports the ones that appear more than once. This is the form a Playwright
 * test can use, because a `page.evaluate`/`page.$$eval` callback is serialized
 * and runs in the browser, where an imported helper is not defined:
 *
 * ```ts
 * const values = await page.$$eval('[data-testid]', (els) =>
 *   els.map((el) => el.getAttribute('data-testid') ?? ''));
 * expect(findDuplicateStampValues(values)).toEqual([]);
 * ```
 *
 * Values that are not stamp values (legacy IDs, foreign attributes) are
 * ignored, exactly like `findDuplicateStamps` ignores them.
 */
export function findDuplicateStampValues(values: readonly string[]): StampDuplicate[] {
  const groups = new Map<string, { parsed: ParsedStamp; count: number }>();
  for (const value of values) {
    if (typeof value !== 'string' || value === '') continue;
    const parsed = parseStampValue(value);
    if (!parsed) continue;
    const group = groups.get(value) ?? { parsed, count: 0 };
    group.count += 1;
    groups.set(value, group);
  }
  return [...groups.entries()]
    .filter(([, group]) => group.count > 1)
    .map(([value, group]) => ({ value, path: group.parsed.path, key: group.parsed.key, count: group.count }))
    .sort((a, b) => (a.value < b.value ? -1 : a.value > b.value ? 1 : 0));
}

/**
 * E2E guard: throws when the rendered DOM contains a duplicated stamp, naming
 * each duplicated value (path and key). It reads the DOM, so it must run INSIDE
 * the page — in application code, an injected script, or a bundle the page
 * loads. A Playwright test cannot import it into `page.evaluate` (the callback
 * is serialized into the browser and the import is not there); read the values
 * with `page.$$eval` and assert on `findDuplicateStampValues` instead.
 *
 * @throws Error listing every duplicated value with its render count.
 */
export function assertNoDuplicateStamps(root?: ParentNode): void {
  const duplicates = findDuplicateStamps(root);
  if (duplicates.length === 0) return;
  const list = duplicates
    .map((d) => {
      const keyPart = d.key !== undefined ? `, key ${JSON.stringify(d.key)}` : '';
      return `"${d.value}" (path "${d.path}"${keyPart}) rendered ${d.count} times`;
    })
    .join('; ');
  throw new Error(
    `[playwright-elements/testids] duplicate test ID stamp(s) in the rendered DOM: ${list}. ` +
      'A semantic path is declared once in code; give every rendered instance a unique key (include the list identity when two lists can hold the same value).',
  );
}
