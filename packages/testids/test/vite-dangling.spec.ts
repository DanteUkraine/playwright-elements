/**
 * Unit contract of the post-transform dangling-reference net.
 *
 * The net exists because a bundle that keeps a removed name throws
 * `ReferenceError` in production while every build step reports success. These
 * cases pin the two halves of the decision: which identifier positions are real
 * reads, and which are declarations or names that merely look like one.
 *
 * The adapter only ever runs in a child process, so it is measured in `lib/`
 * (see check-coverage.sh). Importing the built module keeps this spec's
 * coverage on the artifact that ships instead of the source it was built from.
 */

import { test, expect } from '@playwright/test';
import * as ts from 'typescript';
import { danglingDiagnostic, findDanglingReferences, type DanglingReference } from '../lib/vite/dangling';

const find = (removed: string[], file: string, code: string): DanglingReference[] =>
  findDanglingReferences(ts, new Set(removed), file, code);

test.describe('findDanglingReferences', () => {
  test('reports a removed name that is still read in JSX', () => {
    const code = `export default function App() {\n  return <h1>{panel}</h1>;\n}\n`;
    const found = find(['panel'], 'App.tsx', code);
    expect(found).toEqual([{ name: 'panel', line: 2, character: 15 }]);
  });

  test('reports a plain expression read with its coordinates', () => {
    const code = `const label = 'x';\nconsole.log(panel);\n`;
    expect(find(['panel'], 'main.ts', code)).toEqual([{ name: 'panel', line: 2, character: 13 }]);
  });

  test('an empty removal set is never a finding', () => {
    expect(find([], 'App.tsx', 'export const x = panel;')).toEqual([]);
  });

  test('a name declared again in the result is a different binding', () => {
    const code = `export const panel = 'kept';\nexport const title = panel;\n`;
    expect(find(['panel'], 'App.ts', code)).toEqual([]);
  });

  test('declaration positions are not reads', () => {
    const code = [
      `export const panel = 1;`,
      `function panelFn(panel: string) {`,
      `  const { panel: renamed } = { panel: 'v' };`,
      `  return renamed;`,
      `}`,
      `export { panelFn };`,
    ].join('\n');
    expect(find(['panel'], 'App.ts', code)).toEqual([]);
  });

  test('member, key and attribute positions are not reads of the removed name', () => {
    const code = [
      `const box = { panel: 1 };`,
      `export const a = box.panel;`,
      `export const b = box['panel'];`,
      `export const c = <div panel="x" />;`,
    ].join('\n');
    // A property key, an index and a JSX attribute name are names, not reads.
    expect(find(['panel'], 'App.tsx', code)).toEqual([]);
  });

  test('a read passed as a call argument is reported', () => {
    const code = 'export const value = render(panel);\n';
    expect(find(['panel'], 'App.tsx', code)).toEqual([{ name: 'panel', line: 1, character: 29 }]);
  });

  test('a shorthand inside a JSX spread is a read', () => {
    expect(find(['panel'], 'App.tsx', 'export const view = <h1 {...{ panel }} />;\n')).toHaveLength(1);
  });

  test('a shorthand property IS a read of the removed name', () => {
    // `{ panel }` reads the binding: deleting its declaration leaves a live use,
    // which is how a stripped page threw `panel is not defined`.
    const code = [`const shorthand = { panel };`, `export const value = shorthand;`].join('\n');
    const found = find(['panel'], 'App.tsx', code);
    expect(found).toHaveLength(1);
    expect(found[0].name).toBe('panel');
  });

  test('import specifiers are declarations, so a live import is not dangling', () => {
    const code = `import { panel } from './declarations';\nexport const title = panel;\n`;
    expect(find(['panel'], 'App.ts', code)).toEqual([]);
  });

  test('a namespace read of the removed name is reported', () => {
    const code = `export const value = panel.hero;\n`;
    expect(find(['panel'], 'App.ts', code)).toEqual([{ name: 'panel', line: 1, character: 22 }]);
  });

  test('diagnostic text names the reference and the consequence', () => {
    const message = danglingDiagnostic({ name: 'panel', line: 3, character: 5 });
    expect(message).toContain('DANGLING_REFERENCE');
    expect(message).toContain('"panel"');
    expect(message).toContain('production bundle');
  });
});

/**
 * A member name is a declaration of a shape, not a read. The net is a build
 * failure, so a false positive blocks a project that is correct: an interface
 * `{ panel: string }` next to a removed `panel` declaration must not fail the
 * build, while the initializer that really reads the binding still must.
 */
test.describe('declaration-name positions', () => {
  const nonReads: Record<string, string> = {
    'a class field': 'class C { panel = 1; }\nexport const c = new C();',
    'a class method': 'class C { panel(): number { return 1; } }',
    'an accessor pair': 'class C { get panel() { return 1; } set panel(value: number) {} }',
    'an interface property': 'interface Shape { panel: string }',
    'an interface method': 'interface Shape { panel(): void }',
    'an enum member': 'enum Slot { panel }',
    'an object-literal method': 'const api = { panel(): number { return 1; } };',
    'a label and its break': 'panel: for (;;) { break panel; }',
  };

  for (const [name, code] of Object.entries(nonReads)) {
    test(`is not reported: ${name}`, () => {
      expect(find(['panel'], 'App.tsx', code)).toEqual([]);
    });
  }

  test('the initializer beside a member name is still a read', () => {
    const code = 'class C { other = panel; }\n';
    expect(find(['panel'], 'App.tsx', code)).toEqual([{ name: 'panel', line: 1, character: 19 }]);
  });

  test('an enum member read through its owner is not the binding either', () => {
    expect(find(['panel'], 'App.tsx', 'enum Slot { panel }\nexport const value = Slot.panel;\n')).toEqual([]);
  });
});

test.describe('reads the net must still catch', () => {
  const reads: Record<string, string> = {
    'a typeof query': 'export const kind = typeof panel;',
    'a call': 'export const value = panel();',
    'a default parameter': 'export function render(value = panel) { return value; }',
    'a JSX attribute value': 'export const view = <h1 title={panel} />;',
    'a template interpolation': 'export const value = `${panel}`;',
    'a destructuring write': 'let bag: Record<string, unknown> = {};\n({ panel } = bag);',
    'a type reference': 'export type Alias = panel.Member;',
  };

  for (const [name, code] of Object.entries(reads)) {
    test(`is reported: ${name}`, () => {
      const found = find(['panel'], 'App.tsx', code);
      expect(found.length).toBeGreaterThan(0);
      expect(found[0].name).toBe('panel');
    });
  }

  test('a catch clause binding is a declaration, so its body is not dangling', () => {
    expect(find(['panel'], 'App.ts', 'try { run(); } catch (panel) { console.log(panel); }\n')).toEqual([]);
  });
});
