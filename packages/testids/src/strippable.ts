/**
 * Runtime stripping: the attribute a test needs and production must not ship.
 *
 * Three exports, one flag:
 *
 *   testIds.value(stampId('p'))   // 'pe1.p' while ids are on, undefined when off
 *   testIds.props(stampId('p'))   // { 'data-testid': 'pe1.p' }, or a frozen {}
 *   omitTestIdAttribute(props)    // props unchanged, or a copy without the attribute
 *
 * The flag comes from `./flag`. In Node it reads `PE_TESTIDS=on|off` (both
 * directions override) and falls back to `NODE_ENV !== 'production'`; in a
 * bundle the adapters resolve `./flag` to `./flag.strip` or `./flag.keep`, so
 * the artifact carries the lane the build chose as a constant. The environment
 * alone never decides in a browser: there is no `process` there, and no
 * `define` survives the `typeof process` guard.
 *
 * Browser-safe, zero-dependency.
 *
 * @packageDocumentation
 */

import { DEFAULT_TEST_ID_ATTRIBUTE } from './attribute';
import type { TestId } from './stamp';
import { TEST_IDS_ENABLED } from './flag';

export { TEST_IDS_ENABLED };

/**
 * The frozen `{}` a stripped call returns: one instance for every stripped
 * `props`, so a spread of it adds nothing, and the same object every time.
 */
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
 *
 * `strip` is the build's decision, written into the call by the adapter:
 * `{...omitTestIdAttribute(props)}` is rewritten to
 * `omitTestIdAttribute(props, void 0, <lane>)`. It is not a knob for call
 * sites — the CLI refuses a hand-written attribute or strip argument on a DOM
 * spread (`UNSAFE_SPREAD`), because a call the transformer did not rewrite
 * cannot see the lane. The default is the same decision read from the flag, so
 * Node keeps working and an unrewritten call still follows `PE_TESTIDS` /
 * `NODE_ENV` there.
 *
 * @internal The third argument is written by the build adapters, not by hand.
 */
export const omitTestIdAttribute = <P extends object>(
  props: P,
  attribute: string = DEFAULT_TEST_ID_ATTRIBUTE,
  strip: boolean = !TEST_IDS_ENABLED,
): P => {
  if (!strip) return props;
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
