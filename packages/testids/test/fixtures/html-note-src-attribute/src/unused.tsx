// Named only inside a place the entry scan must ignore (an HTML comment / an
// attribute value): no page bundles this file, so its raw attribute must never
// be analyzed — pulling it in would fail the build.
export function Unused() {
  return <div data-testid="unused-marker">unused</div>;
}
