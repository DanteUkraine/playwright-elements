/**
 * Deterministic TypeScript renderer (node-only).
 *
 * Stable code-unit sort order, UTF-8, LF, trailing newline, escaped TS/CSS
 * literals, generator ownership header. No timestamps, absolute paths, cwd or
 * scan order leaks into the output. Values in the generated module are built
 * with the same public builders the JSX runtime uses, so they match byte for
 * byte.
 */

import { assertNoPrefixCollisions, bareFactory, factory, sid } from '../builder';
import {
  GENERATOR_HEADER,
  MACRO_GENERATOR_HEADER,
  KEY_ENCODER_SOURCE,
  compare,
  kindOf,
  pathKey,
  quoted,
  type Entry,
  type RenderOptions,
  type Scope,
} from './model';
import type { StampRecord } from './stamps';

type Tree<T> = Map<string, Tree<T> | T>;
type Mode = 'exact' | 'family';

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

export function render(
  entries: readonly Entry[],
  scopes: readonly Scope[],
  paths: Map<string, Entry>,
  options: RenderOptions,
): string {
  const imports = new Set(['assertNoPrefixCollisions']);
  const registry: Record<string, unknown> = {};
  const idCode = entries.map((entry): [readonly string[], string] => {
    const kind = kindOf(entry);
    const generic = kind === undefined ? '' : `<${quoted(kind)}>`;
    if (entry.type === 'static') {
      imports.add('sid');
      registry[pathKey(entry.path)] = sid(entry.value!);
      return [entry.path, `sid${generic}(${quoted(entry.value!)})`];
    }
    if (entry.type === 'bare') {
      imports.add('bareFactory');
      registry[pathKey(entry.path)] = bareFactory();
      return [entry.path, `bareFactory${generic}()`];
    }
    imports.add('factory');
    const aliasPrefixes = [...new Set((entry.aliases ?? []).map((alias) => {
      const target = paths.get(pathKey(alias.target))!;
      return target.value ?? target.prefix!;
    }))].sort(compare);
    registry[pathKey(entry.path)] = factory(entry.prefix!, { aliasPrefixes });
    const args = aliasPrefixes.length ? `, { aliasPrefixes: [${aliasPrefixes.map(quoted).join(', ')}] }` : '';
    return [entry.path, `factory${generic}(${quoted(entry.prefix!)}${args})`];
  });
  // Cross-check the generated shape with the library's own runtime guard.
  assertNoPrefixCollisions(registry);

  const chunks = [
    GENERATOR_HEADER,
    `import { ${[...imports].sort(compare).join(', ')} } from '@playwright-elements/testids/builder'`,
  ];

  const selectorImports = new Set<string>();
  const attr = quoted(options.attribute);
  const select = (entry: Entry, mode: Mode, key: string): string => {
    const member = `ids.${pathKey(entry.path)}`;
    if (mode === 'family') {
      selectorImports.add('testIdPrefixSelector');
      return `testIdPrefixSelector(${member}, ${attr})`;
    }
    selectorImports.add('testIdSelector');
    return `testIdSelector(${member}${entry.type === 'static' ? '' : `(${key})`}, ${attr})`;
  };

  const projections: string[] = [];
  if (options.selectors) {
    const selectors = entries.map((entry): [readonly string[], string] => {
      const signature = entry.type === 'static' ? '()' : '(key: string | number)';
      const exact = `exact: ${signature} => ${select(entry, 'exact', 'key')}`;
      const family = entry.type === 'factory' ? `, family: () => ${select(entry, 'family', '')}` : '';
      return [entry.path, `{ ${exact}${family} }`];
    });
    projections.push(`export const selectors = {\n${treeSource(treeFrom(selectors), (value) => value)}\n} as const`);
  }

  if (scopes.length) {
    const scopeCode = [...scopes]
      .sort((a, b) => compare(a.name, b.name))
      .map((scope) => {
        const parent = paths.get(pathKey(scope.parent))!;
        const target = paths.get(pathKey(scope.target))!;
        const parameters = [
          parent.type !== 'static' && scope.parentMode === 'exact' && 'parentKey',
          target.type !== 'static' && scope.mode === 'exact' && 'targetKey',
        ].filter(Boolean) as string[];
        const args = parameters.length
          ? `{ ${parameters.join(', ')} }: { ${parameters.map((name) => `${name}: string | number`).join('; ')} }`
          : '';
        return `  ${scope.name}: (${args}) => ({ parent: ${select(parent, scope.parentMode, 'parentKey')}, target: ${select(target, scope.mode, 'targetKey')} }),`;
      });
    projections.push(`export const selectorScopes = {\n${scopeCode.join('\n')}\n} as const`);
  }

  const keyCode = entries.flatMap((entry): [readonly string[], string][] => {
    if (!entry.keyCodec) return [];
    const types = entry.keyCodec;
    return [[entry.path, `(...parts: [${types.join(', ')}]) => encodeKeyV1(parts, [${types.map(quoted).join(', ')}])`]];
  });
  if (keyCode.length) {
    projections.push(
      `// Lengths count UTF-16 code units. Preserve the segment types and the codec version.\n${KEY_ENCODER_SOURCE}\n\nexport const keys = {\n${treeSource(treeFrom(keyCode), (value) => value)}\n} as const`,
    );
  }

  if (selectorImports.size) {
    chunks.push(`import { ${[...selectorImports].sort(compare).join(', ')} } from '@playwright-elements/testids/selectors'`);
  }
  if (options.selectors || scopes.length || options.attribute !== 'data-testid') {
    projections.unshift(`export const testIdAttribute = ${attr}`);
  }
  chunks.push('', `export const ids = {\n${treeSource(treeFrom(idCode), (value) => value)}\n} as const`, '', 'assertNoPrefixCollisions(ids)');
  return chunks.join('\n') + (projections.length ? '\n\n' + projections.join('\n\n') : '') + '\n';
}

/**
 * Macro-mode renderer: the JSX stamps are the single source of declaration, and
 * the generated module exposes them as `ids` / `selectors`:
 *
 *   ids.watchlist.root              // TestId<'watchlist.root'>
 *   ids.watchlist.row('AAPL')       // TestId<'watchlist.row'>, runtime-checked key
 *   selectors.watchlist.root        // '[data-testid="pe1.watchlist.root"]'
 *   selectors.watchlist.row.exact('AAPL')
 *   selectors.watchlist.row.family()
 *
 * Values and selectors come from the shared `@playwright-elements/testids/stamp`
 * codec, so the registry, the E2E transform and the browser agree byte for byte.
 * Deterministic: stamps sorted by path (code-unit order), tree segments sorted,
 * LF, trailing newline.
 */
export function renderStamps(stamps: readonly StampRecord[], options: RenderOptions): string {
  const sorted = [...stamps].sort((a, b) => compare(a.path, b.path));
  const idLeaves = sorted.map((stamp): [readonly string[], string] => {
    const path = stamp.path;
    const segments = path.split('.');
    return [
      segments,
      stamp.dynamic
        ? `(key: string): TestId<${quoted(path)}> => stampId(${quoted(path)}, key)`
        : `stampId(${quoted(path)})`,
    ];
  });
  const selectorLeaves = sorted.map((stamp): [readonly string[], string] => {
    const path = stamp.path;
    const segments = path.split('.');
    return [
      segments,
      stamp.dynamic
        ? `{ exact: (key: string): string => stampExactSelector(${quoted(path)}, key), family: (): string => stampFamilySelector(${quoted(path)}) }`
        : `stampSelector(${quoted(path)})`,
    ];
  });
  const header = MACRO_GENERATOR_HEADER;
  // `--no-selectors` is honoured here too: a project that disables selectors
  // must not get a `selectors` export (and its selector imports) back.
  const imports = options.selectors
    ? `import { stampExactSelector, stampFamilySelector, stampId, stampSelector } from '@playwright-elements/testids/stamp';`
    : `import { stampId } from '@playwright-elements/testids/stamp';`;
  const lines = [
    header,
    imports,
    `import type { TestId } from '@playwright-elements/testids/builder';`,
    '',
    `export const testIdAttribute = ${quoted(options.attribute)};`,
    '',
    `export const ids = {\n${treeSource(treeFrom(idLeaves), (value) => value)}\n} as const`,
    '',
  ];
  if (options.selectors) {
    lines.push(`export const selectors = {\n${treeSource(treeFrom(selectorLeaves), (value) => value)}\n} as const`, '');
  }
  return lines.join('\n');
}
