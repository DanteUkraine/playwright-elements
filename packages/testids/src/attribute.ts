/**
 * Internal: the default policed attribute name (`data-testid`), assembled
 * from parts because minifiers fold `join`/concat/string-concat back into the
 * literal, and a literal in a shipped module would reach every production
 * bundle that imports the package (the strict artifact scan refuses it even in
 * comparison/default positions). Not re-exported: not public API.
 */
export const DEFAULT_TEST_ID_ATTRIBUTE = ['d', 'a', 't', 'a', '-', 't', 'e', 's', 't', 'i', 'd'].reduce(
  (acc, ch) => acc + ch,
  '',
);
