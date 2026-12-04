// Named only in a `data-src` attribute of admin/index.html: no page bundles it,
// so it must never be analyzed — the raw attribute below would fail the build
// if the walk pulled it in.
export function Never() {
  return <div data-testid="never-marker">never</div>;
}
