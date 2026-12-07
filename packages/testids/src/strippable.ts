/**
 * Strippable Attribute Module
 *
 * Provides `createStrippableAttribute` — a universal primitive for attributes
 * that should be present during development/testing and absent from production
 * builds (e.g. data-testid, data-section-part, data-qa).
 *
 * The strip decision is a single build-time-foldable module constant (R2):
 * bundlers using `define` / DefinePlugin / esbuild --define replace the
 * `process.env` references at build time, eliminating the dead branch.
 *
 * Default is EMIT (R3): NODE_ENV !== "production" -> emit. Only an explicit
 * production signal disables.
 *
 * The flag is overridable independently of NODE_ENV (R4): PE_TESTIDS=on|off
 * overrides in BOTH directions, enabling a production-mode build WITH ids
 * for an end-to-end lane that validates the shipped artifact.
 *
 * @packageDocumentation
 */

import type { TestId, IdFactory } from './builder';
import { DEFAULT_TEST_ID_ATTRIBUTE } from './attribute';

/**
 * R2/R3/R4 — the ONE decision, made once at module scope.
 *
 * Written as literal `process.env.X` member expressions so that
 * DefinePlugin / Vite `define` / esbuild `--define` replace them at build
 * time and the dead branch is eliminated rather than evaluated per render.
 * The `typeof process` guard keeps the module importable in a browser or
 * edge runtime where `process` is absent; consumers on those runtimes
 * configure `define` and the guard folds away with everything else.
 */
const NODE_ENV: string | undefined =
  typeof process !== 'undefined' && process.env
    ? process.env.NODE_ENV
    : undefined;

const OVERRIDE: string | undefined =
  typeof process !== 'undefined' && process.env
    ? process.env.PE_TESTIDS
    : undefined;

/**
 * Whether test-id attributes are emitted.
 *
 * R3: default is EMIT. Only an explicit production signal disables.
 * R4: PE_TESTIDS overrides NODE_ENV in BOTH directions.
 */
export const TEST_IDS_ENABLED: boolean =
  OVERRIDE === 'on' ? true
  : OVERRIDE === 'off' ? false
  : NODE_ENV !== 'production';

/**
 * R8 — one frozen instance shared by every stripped stamp, so stripping
 * allocates nothing per render and cannot be mutated by a caller.
 */
const NOTHING: Readonly<Record<string, string>> = Object.freeze({});

/**
 * Quote a value for a CSS attribute selector.
 *
 * A CSS string may not contain a raw control character: a literal newline in
 * the value made `querySelector` throw a SyntaxError in every engine while the
 * attribute itself was perfectly legal, so control characters (U+0001–U+001F,
 * U+007F) are written as `\XX ` hex escapes. Backslashes and double-quotes are
 * escaped as before. The ID's own bytes never change — only their CSS spelling —
 * so the selector still matches the exact attribute value. U+0000 is the one
 * exception: it has no CSS spelling at all (`\00` decodes to U+FFFD), so `quote`
 * throws instead of emitting a selector that would match the wrong element.
 */
export const quote = (value: string): string => {
  // U+0000 has no CSS spelling: a `\00` hex escape decodes to U+FFFD per the
  // CSS spec, so the escaped selector would match a DIFFERENT attribute value
  // (the one containing U+FFFD). No attribute selector can express NUL, so the
  // value is rejected explicitly instead of producing a wrong selector.
  if (value.includes('\x00')) {
    throw new Error(
      'a CSS attribute selector cannot express U+0000: a `\\00` hex escape decodes to U+FFFD, so the selector would match the wrong element; remove the NUL from the test ID',
    );
  }
  return `"${value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/[\x01-\x1f\x7f]/g, (char) => `\\${char.charCodeAt(0).toString(16).padStart(2, '0')} `)}"`;
};

/**
 * A strippable attribute handler. Created by `createStrippableAttribute`.
 *
 * The `props` and `value` methods honour the strip flag (R6):
 * - When enabled: `props` returns `{ [attr]: id }`, `value` returns the id string.
 * - When stripped: `props` returns frozen `{}`, `value` returns `undefined`.
 *
 * The `selector` family NEVER strips (R1): selectors READ an attribute, they
 * do not emit one, and the id VALUE is identical in every mode. This is what
 * lets a unit test, a runtime query and an e2e spec share one selector builder.
 */
export interface StrippableAttribute<Name extends string = string> {
  /** The attribute this instance owns, e.g. "data-testid". */
  readonly attribute: string;
  /** R5 — the active mode, so a consumer can assert on it. */
  readonly enabled: boolean;

  /** R6 spread form. R7: one static type. R8: frozen {} when stripped. */
  props(id: TestId<Name> | string): Readonly<Record<string, string>>;
  /** R6 bound form: undefined makes the framework omit the attribute. */
  value(id: TestId<Name> | string): string | undefined;

  /**
   * R1 — selectors are NEVER stripped. They READ an attribute, they do
   * not emit one, and the id VALUE is identical in every mode.
   */
  selector(id: TestId<Name> | string): string;
  prefixSelector(factory: IdFactory<Name>): string;
  containsSelector(fragment: string): string;
  endsWithSelector(suffix: string): string;
  /** Present with any value — for "did anything stamp this?" sweeps. */
  anySelector(): string;
}

/**
 * Creates a strippable attribute handler.
 *
 * @param attribute - The HTML attribute name (e.g. "data-testid", "data-qa")
 * @param options.enabled - Override the global flag. Use `true` for attributes
 *   that must NEVER be stripped (e.g. read by production CSS). Use `false` for
 *   always-strip. Omit to follow the global `TEST_IDS_ENABLED` flag.
 *
 * @example
 * ```typescript
 * // Canonical instance for data-testid:
 * const testIds = createStrippableAttribute("data-testid");
 *
 * // Never strip (read by production CSS):
 * const sectionKind = createStrippableAttribute("data-section-kind", {
 *   enabled: true,
 * });
 *
 * // Custom attribute name:
 * const qaIds = createStrippableAttribute("data-qa");
 * ```
 */
export const createStrippableAttribute = <Name extends string = string>(
  attribute: string,
  options: { enabled?: boolean } = {},
): StrippableAttribute<Name> => {
  const enabled = options.enabled ?? TEST_IDS_ENABLED;

  return {
    attribute,
    enabled,

    // The branch is resolved ONCE, at creation. The hot path that runs on
    // every render carries no condition at all (R2: one decision, not one
    // decision per stamp).
    props: enabled
      ? (id) => ({ [attribute]: id as string })
      : () => NOTHING,

    value: enabled
      ? (id) => id as string
      : () => undefined,

    selector: (id) => `[${attribute}=${quote(id as string)}]`,

    prefixSelector: (factory) => {
      if (!factory.prefix) {
        throw new Error(
          `${attribute}: prefixSelector requires a non-empty prefix`,
        );
      }
      // The trailing "-" is load-bearing. A factory emits `${prefix}-${key}`,
      // so without the delimiter a factory with prefix "idx-consent" also
      // matches the STATIC id "idx-consents".
      return `[${attribute}^=${quote(`${factory.prefix}-`)}]`;
    },

    containsSelector: (fragment) => `[${attribute}*=${quote(fragment)}]`,
    endsWithSelector: (suffix) => `[${attribute}$=${quote(suffix)}]`,
    anySelector: () => `[${attribute}]`,
  };
};

// ---------------------------------------------------------------------------
// The canonical instance — the test-id module becomes one application of the
// primitive rather than the whole product.
// ---------------------------------------------------------------------------

/** Canonical strippable attribute for `data-testid`. */
export const testIds = createStrippableAttribute(DEFAULT_TEST_ID_ATTRIBUTE);

/**
 * Verified forwarding helper for DOM elements: returns `props` unchanged when
 * test IDs are enabled (the E2E lane), and a shallow copy WITHOUT the reserved
 * attribute — compared case-insensitively, because the HTML parser lowercases
 * attribute names, so `DATA-TESTID` renders as `data-testid` — when stripping
 * is on (production). Spread it directly on a DOM element:
 *
 * ```tsx
 * function Card({ title, ...rest }: Props) {
 *   return <h1 title={title} {...omitTestIdAttribute(rest)}>Ready</h1>;
 * }
 * ```
 *
 * The strict Vite adapter recognizes this call by symbol and allows the
 * spread on a DOM element; every other opaque or rest spread there is
 * refused (`UNSAFE_SPREAD`), because no static analysis can exclude the
 * reserved key under a runtime-computed name. Prop order, getters, `ref`,
 * handlers and ARIA props are preserved (a spread reads them the same way).
 * When stripping, every own enumerable value is read before the reserved key
 * is dropped, so a getter's side effect runs in BOTH lanes: the E2E lane hands
 * the object to the renderer, which reads every prop, and a copy that skipped
 * the reserved getter made the same component render differently in the two
 * builds. The copy carries the object's OWN ENUMERABLE properties — symbol keys
 * included (`Object.keys` reports none of them) — and defines each one with
 * `Object.defineProperty`, so a props object holding an own `__proto__` key
 * keeps it as a plain property instead of re-pointing the copy's prototype.
 *
 * @param props - The props object to forward
 * @param attribute - The reserved attribute name (defaults to `data-testid`)
 * @param strip - Force stripping on. The strict Vite adapter passes `true` in
 *   production builds, because the runtime flag is not folded the same way by
 *   every bundler; defaults to the runtime `TEST_IDS_ENABLED` flag.
 */
export const omitTestIdAttribute = <P extends object>(
  props: P,
  attribute: string = DEFAULT_TEST_ID_ATTRIBUTE,
  strip: boolean = !TEST_IDS_ENABLED,
): P => {
  if (!strip) return props;
  const reserved = attribute.toLowerCase();
  const out: Record<string, unknown> = {};
  // OWN keys, not `Object.keys`: a props object may carry an own enumerable
  // SYMBOL key, and `Object.keys` never reports one. The copy dropped it while
  // the E2E lane handed the same object over untouched, so `Object.hasOwn`
  // disagreed between the two builds.
  for (const key of Reflect.ownKeys(props)) {
    const descriptor = Object.getOwnPropertyDescriptor(props, key);
    if (!descriptor || !descriptor.enumerable) continue;
    // Read EVERY own enumerable value, the reserved key included, before
    // deciding: the E2E lane hands the object to React, which reads every prop,
    // so a getter's side effect runs there. Copying only the forwarded keys
    // skipped the reserved getter and the same component rendered different
    // text in the two builds. A shallow copy reads the same values exactly once.
    const value = (props as Record<PropertyKey, unknown>)[key];
    // A symbol key can never be the reserved (string) attribute name.
    if (typeof key === 'string' && key.toLowerCase() === reserved) continue;
    // `defineProperty`, not `out[key] = value`: assigning `__proto__` runs the
    // inherited `Object.prototype` setter and REPLACES the copy's prototype
    // instead of creating the own property, so a props object built with
    // `Object.fromEntries([['__proto__', …]])` lost that key in production only.
    Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true });
  }
  return out as P;
};

/**
 * A5 — factory for a configurable attribute name. Returns the bound helpers
 * for a custom attribute (e.g. data-qa, data-pw). Avoids global mutable state:
 * each call produces an isolated instance with no order-of-import hazard.
 *
 * @example
 * ```typescript
 * const myIds = createTestIds({ attribute: 'data-qa' });
 * myIds.props(id)     // { 'data-qa': 'value' } | {}
 * myIds.selector(id)  // '[data-qa="value"]'
 * myIds.value(id)     // 'value' | undefined
 * ```
 */
export const createTestIds = (options: {
  attribute: string;
  enabled?: boolean;
}): StrippableAttribute => createStrippableAttribute(options.attribute, { enabled: options.enabled });
