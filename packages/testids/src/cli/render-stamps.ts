/**
 * Deterministic renderer of the generated module (node-only).
 *
 * The JSX stamps are the single source of declaration, and the generated
 * module exposes them as `ids` / `selectors`:
 *
 *   ids.watchlist.root              // TestId<'watchlist.root'>
 *   ids.watchlist.row('AAPL')       // TestId<'watchlist.row'>
 *   selectors.watchlist.root        // '[data-testid="pe1.watchlist.root"]'
 *   selectors.watchlist.row.exact('AAPL')
 *   selectors.watchlist.row.family()
 *
 * Values and selectors come from the shared `@playwright-elements/testids/stamp`
 * codec, so the module, the E2E transform and the browser agree byte for byte.
 * Deterministic: stamps sorted by path (code-unit order), tree segments sorted,
 * LF, trailing newline, no timestamps or absolute paths.
 */

import { DEFAULT_TEST_ID_ATTRIBUTE } from '../attribute';
import { GENERATOR_HEADER, compare, quoted } from './header';
import type { StampRecord } from './stamps';

type Tree<T> = Map<string, Tree<T> | T>;

function treeFrom<T>(items: readonly (readonly [readonly string[], T])[]): Tree<T> {
  const tree: Tree<T> = new Map();
  for (const [path, value] of items) {
    let branch = tree;
    for (const part of path.slice(0, -1)) {
      let child = branch.get(part) as Tree<T> | undefined;
      if (!child) branch.set(part, (child = new Map()));
      branch = child;
    }
    branch.set(path[path.length - 1], value);
  }
  return tree;
}

function treeSource<T>(tree: Tree<T>, leaf: (value: T) => string, depth = 1): string {
  const indent = '  '.repeat(depth);
  return [...tree]
    .sort(([a], [b]) => compare(a, b))
    .map(([name, value]) => {
      const code = value instanceof Map ? `{\n${treeSource(value, leaf, depth + 1)}\n${indent}}` : leaf(value);
      return `${indent}${name}: ${code},`;
    })
    .join('\n');
}

export function renderStamps(stamps: readonly StampRecord[]): string {
  const sorted = [...stamps].sort((a, b) => compare(a.path, b.path));
  const idLeaves = sorted.map((stamp): [readonly string[], string] => {
    const segments = stamp.path.split('.');
    return [
      segments,
      stamp.dynamic
        ? `(key: string): TestId<${quoted(stamp.path)}> => stampId(${quoted(stamp.path)}, key)`
        : `stampId(${quoted(stamp.path)})`,
    ];
  });
  const selectorLeaves = sorted.map((stamp): [readonly string[], string] => {
    const segments = stamp.path.split('.');
    return [
      segments,
      stamp.dynamic
        ? `{ exact: (key: string): string => stampExactSelector(${quoted(stamp.path)}, key), family: (): string => stampFamilySelector(${quoted(stamp.path)}) }`
        : `stampSelector(${quoted(stamp.path)})`,
    ];
  });
  const lines = [
    GENERATOR_HEADER,
    `import { stampExactSelector, stampFamilySelector, stampId, stampSelector } from '@playwright-elements/testids/stamp';`,
    `import type { TestId } from '@playwright-elements/testids/stamp';`,
    '',
    // The attribute is fixed: the adapters and `stampProps` write `data-testid`
    // and nothing in the lane can configure it, so the registry states the one
    // value instead of mirroring a flag that no longer exists.
    `export const testIdAttribute = ${quoted(DEFAULT_TEST_ID_ATTRIBUTE)};`,
    '',
    `export const ids = {\n${treeSource(treeFrom(idLeaves), (value) => value)}\n} as const`,
    '',
    `export const selectors = {\n${treeSource(treeFrom(selectorLeaves), (value) => value)}\n} as const`,
    '',
  ];
  return lines.join('\n');
}
