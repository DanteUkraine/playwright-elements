import { defineTestId, testIdProps } from '@playwright-elements/testids';

const rootId = defineTestId('alias.spread');

/**
 * A spread object is not the literal it started as.
 *
 * `alias` is the same object as `props`, and the write below uses a key built at
 * runtime, so no static scan can exclude the reserved attribute. The production
 * build must refuse the spread instead of trusting the initial literal (it used
 * to ship `data-testid="via-alias"`).
 */
const attr = ['data', 'testid'].join(document.documentElement.dataset.separator ?? '-');
const props: Record<string, string> = { title: 'safe' };
const alias = props;
alias[attr] = 'via-alias';

export default function App() {
  return (
    <main {...props} {...testIdProps(rootId)}>
      Hello
    </main>
  );
}
