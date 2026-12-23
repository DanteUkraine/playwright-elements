// An svg made a component as svgr's default Babel step emits it: calls, no JSX.
module.exports = function svgLoader() {
  return "import { createElement } from 'react';\nexport default function Icon(props) { return createElement('svg', { title: 'svg loader: ran', ...props }); }\n";
};
