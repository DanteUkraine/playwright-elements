/**
 * The brand every test ID carries.
 *
 * 2.0 keeps exactly one thing from the former builder module: the type. IDs are
 * produced by the stamp codec (`stampId`, the JSX stamp), never by a factory.
 *
 * @packageDocumentation
 */

/**
 * Branded string type for `data-testid` values.
 *
 * Uses a STRUCTURAL string brand ("pe/testids") so that two installed copies
 * of this package produce interoperable types (F3). A `unique symbol` would
 * make copies mutually unassignable (F2), which is a realistic hoisting
 * outcome once two packages depend on this one.
 *
 * The `Kind` parameter is optional (defaults to `string`) and provides IDE
 * autocompletion and light category grouping. It is covariant, not invariant:
 * `TestId<'button'>` is assignable to `TestId<string>` but not vice versa.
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
