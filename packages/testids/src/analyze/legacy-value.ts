/**
 * The 1.x path-to-value normalisation, kept INTERNAL.
 *
 * 2.0 deletes the public `testIdPathToValue` helper, but the adapter still has
 * to recognise a `defineTestId` declaration left in the tree and refuse it with
 * `LEGACY_DECLARATION`; recognising it means computing the value a 1.x
 * declaration would have produced. Nothing in the stamp lane uses this.
 */
export const legacyTestIdPathToValue = (path: string): string =>
  path
    .split('.')
    .map((segment) => segment.replace(/([a-z0-9])([A-Z])/g, '$1-$2').replace(/([A-Z])([A-Z][a-z])/g, '$1-$2'))
    .join('-')
    .toLowerCase();
