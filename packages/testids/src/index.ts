/**
 * @playwright-elements/testids — the zero-dependency entry point.
 *
 * Re-exports the stamp codec and the runtime stripping helpers. There is no
 * builder module in 2.0: an ID comes from a stamp (`testIdProps` in JSX,
 * `stampId` in code), never from a factory.
 *
 * @packageDocumentation
 */

export * from './stamp';
export * from './strippable';
