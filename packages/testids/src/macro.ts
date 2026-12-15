/**
 * The ambient stamp (types only).
 *
 * `testIdProps` is not a function you import: the build rewrites the call, and
 * a call the build did not rewrite is a bug the analyzer reports. So the name
 * exists only in the type system, and it exists in every module that opts in
 * with
 *
 *   { "compilerOptions": { "types": ["@playwright-elements/testids/macro"] } }
 *
 * Without that line `tsc` fails on the name — which is the point: a module that
 * uses the macro must declare that it is macro code.
 *
 * The return type is the shape a JSX spread accepts. It is deliberately not a
 * branded type: the value never reaches the browser in macro mode, and in the
 * lanes where it does (`stampId`) the value is a `TestId`, not this.
 */

declare global {
  /**
   * The reserved compile-time stamp.
   *
   * @param path - dot-separated lowercase path, e.g. `board.header`
   * @param key - optional string-typed binding for an instance key
   */
  function testIdProps(path: string, key?: string): Record<string, string>;
}

export {};
