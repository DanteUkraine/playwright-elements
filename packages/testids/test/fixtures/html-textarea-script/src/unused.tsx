// Named only inside a <textarea> sample: the browser renders that as text, no
// page bundles this file, so its raw attribute must never be analyzed.
export function Unused() {
  return <div data-testid="unused-marker">unused</div>;
}
