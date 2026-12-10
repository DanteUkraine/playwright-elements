/**
 * Runtime stripping: the attribute a test needs and production must not ship.
 *
 * Three exports, one flag:
 *
 *   testIds.value(stampId('p'))   // 'pe1.p' while ids are on, undefined when off
 *   testIds.props(stampId('p'))   // { 'data-testid': 'pe1.p' }, or a frozen {}
 *   omitTestIdAttribute(props)    // props unchanged, or a copy without the attribute
 *
 * The flag is a module constant folded by the bundler: `PE_TESTIDS=on|off`
 * overrides in both directions, otherwise `NODE_ENV !== 'production'` decides.
 * A browser bundle has no `process.env` unless the bundler defines it, so in
 * runtime mode the build must define `NODE_ENV` — otherwise the fallback reads
 * "not production" and the attribute ships.
 *
 * Browser-safe, zero-dependency.
 *
 * @packageDocumentation
 */

import { DEFAULT_TEST_ID_ATTRIBUTE } from './attribute';
import type { TestId } from './builder';

const ENV: Record<string, string | undefined> | undefined =
  typeof process !== 'undefined' && process.env ? process.env : undefined;

/** R5 — the active mode, so a consumer can assert on it. */
export const TEST_IDS_ENABLED: boolean =
  ENV?.PE_TESTIDS === 'on' ? true : ENV?.PE_TESTIDS === 'off' ? false : ENV?.NODE_ENV !== 'production';

/** R8 — one frozen instance shared by every stripped value. */
const NOTHING: Readonly<Record<string, string>> = Object.freeze({});

/**
 * The canonical strippable attribute: `value` for a template binding, `props`
 * for a spread. Both follow `TEST_IDS_ENABLED`; neither reads the DOM.
 */
export const testIds = Object.freeze({
  /** The string while test IDs are on, `undefined` when they are off. */
  value(id: TestId | string): string | undefined {
    return TEST_IDS_ENABLED ? String(id) : undefined;
  },
  /** `{ 'data-testid': id }`, or a frozen `{}` when they are off. */
  props(id: TestId | string): Readonly<Record<string, string>> {
    if (!TEST_IDS_ENABLED) return NOTHING;
    return { [DEFAULT_TEST_ID_ATTRIBUTE]: String(id) };
  },
});

/**
 * Returns the props unchanged while test IDs are on, and a copy without the
 * test-ID attribute when they are off.
 *
 * The comparison is case-insensitive (`DATA-TESTID` is the same attribute to
 * the HTML parser), every other own enumerable property survives — symbol keys
 * included — and the copy is built with `Object.defineProperty`, so an own
 * `__proto__` key stays a plain property instead of re-pointing the copy's
 * prototype. Values are read exactly once: the enabled lane hands the object
 * to the host, which reads every prop, so a getter runs there too.
 */
export const omitTestIdAttribute = <P extends object>(props: P, attribute: string = DEFAULT_TEST_ID_ATTRIBUTE): P => {
  if (TEST_IDS_ENABLED) return props;
  const reserved = attribute.toLowerCase();
  const out: Record<string, unknown> = {};
  for (const key of Reflect.ownKeys(props)) {
    const descriptor = Object.getOwnPropertyDescriptor(props, key);
    if (!descriptor || !descriptor.enumerable) continue;
    const value = (props as Record<PropertyKey, unknown>)[key];
    if (typeof key === 'string' && key.toLowerCase() === reserved) continue;
    Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true });
  }
  return out as P;
};
