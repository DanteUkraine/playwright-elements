/**
 * Type-level contract of the generated macro registry. Compiled by tsc in the
 * macro-browser spec (NOT a Playwright test): every @ts-expect-error must error.
 */
import { ids, selectors, testIdAttribute } from './testIds/registry.generated';
import type { TestId } from '@playwright-elements/testids/builder';

const root: TestId<'watchlist.root'> = ids.watchlist.root;
const row: TestId<'watchlist.row'> = ids.watchlist.row('tech/AAPL');
const list: TestId<'watchlist.list'> = ids.watchlist.list('tech');

// @ts-expect-error a plain string is not assignable to a branded TestId
const plainString: TestId<'watchlist.row'> = 'pe1.watchlist.row@9:tech/AAPL';

// @ts-expect-error an ID of another kind is not assignable to TestId<'watchlist.row'>
const otherKind: TestId<'watchlist.row'> = ids.watchlist.root;

// @ts-expect-error the factory takes a string key, not a number
ids.watchlist.row(123);

const rootSelector: string = selectors.watchlist.root;
const exactSelector: string = selectors.watchlist.row.exact('tech/AAPL');
const familySelector: string = selectors.watchlist.row.family();
const attr: string = testIdAttribute;

export { root, row, list, plainString, otherKind, rootSelector, exactSelector, familySelector, attr };
