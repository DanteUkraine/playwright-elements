/**
 * Runtime mode, the way a template does it: the attribute is a value the host
 * renders, not a macro the build rewrites. `undefined` renders as no attribute.
 */
import { stampId } from '@playwright-elements/testids/stamp';
import { testIds } from '@playwright-elements/testids/strippable';

const props = testIds.props(stampId('board.header'));
const main = document.createElement('main');
for (const [name, value] of Object.entries(props)) {
  if (typeof value === 'string') main.setAttribute(name, value);
}
main.textContent = 'Board';
document.querySelector('#app')?.append(main);
