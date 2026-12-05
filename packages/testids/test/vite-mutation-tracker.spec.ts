/**
 * The mutation tracker, measured against `lib/`.
 *
 * `createMutationTracker` decides whether a program writes into the object a
 * binding holds - through aliases, `delete`, `++`, keyed mutators, or a local
 * function the object is passed to. The JSX-spread check and the stamp proof
 * both hang on it: a missed write ships a page that lost an effect, a phantom
 * write blocks a correct build. These cases pin each write shape and the
 * keyed-filter escape hatch (`attrs.title = 'updated'` is not a test-id write).
 */

import { test, expect } from '@playwright/test';
import { unwrapped } from '../lib/cli/resolve';
import { createMutationTracker, type MutationFilter } from '../lib/vite/purity';
import { makeCanonical } from '../lib/vite/symbols';

const ts = require('typescript') as typeof import('typescript');

const programFor = (code: string): { program: import('typescript').Program; source: import('typescript').SourceFile } => {
  const fileName = '/virtual/tracker.tsx';
  const source = ts.createSourceFile(fileName, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const options: import('typescript').CompilerOptions = {
    noLib: true,
    jsx: ts.JsxEmit.Preserve,
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
  };
  const host: import('typescript').CompilerHost = {
    getSourceFile: (name) => (name === fileName ? source : undefined),
    getDefaultLibFileName: () => '/virtual/lib.d.ts',
    writeFile: () => undefined,
    getCurrentDirectory: () => '/virtual',
    getCanonicalFileName: (name) => name,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n',
    fileExists: (name) => name === fileName,
    readFile: () => undefined,
  };
  return { program: ts.createProgram({ rootNames: [fileName], options, host }), source };
};

/**
 * Runs the tracker over `code` and returns the write it finds for the binding
 * `name` (a variable or a class), or undefined when the object is never written.
 */
const mutationOf = (code: string, name: string, filter?: MutationFilter) => {
  const { program, source } = programFor(code);
  const checker = program.getTypeChecker();
  const tracker = createMutationTracker({
    ts,
    checker,
    canonical: makeCanonical(ts, checker),
    unwrapped: (expression) => unwrapped(ts, expression),
  });
  let declaration: import('typescript').VariableDeclaration | import('typescript').ClassDeclaration | undefined;
  const visit = (node: import('typescript').Node): void => {
    if (
      (ts.isVariableDeclaration(node) || ts.isClassDeclaration(node)) &&
      ts.isIdentifier(node.name) &&
      node.name.text === name
    ) {
      declaration = node;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (!declaration) throw new Error(`no declaration named ${name} in the probe source`);
  const symbol = checker.getSymbolAtLocation(declaration.name);
  if (!symbol) throw new Error(`no symbol for ${name}`);
  return tracker.mutationOf(symbol, declaration, filter);
};

/** Only writes to the policed key count - the JSX-spread filter. */
const attributeFilter: MutationFilter = { keyIsSafe: (key) => key === 'data-testid' };
/** Every statically named key except `hasInstance` is safe - the instanceof filter. */
const hasInstanceFilter: MutationFilter = { keyIsSafe: (key) => key !== undefined && key !== 'hasInstance' };

test.describe('direct writes', () => {
  test('a member assignment', () => {
    const found = mutationOf("const row = { id: 'w1' }; row.id = 'w2';", 'row');
    expect(found?.getText()).toBe('row.id');
  });

  test('an element assignment with a literal key', () => {
    const found = mutationOf("const row = { id: 'w1' }; row['id'] = 'w2';", 'row');
    expect(found?.getText()).toBe("row['id']");
  });

  test('a compound assignment', () => {
    const found = mutationOf('const row = { n: 1 }; row.n += 1;', 'row');
    expect(found?.getText()).toBe('row.n');
  });

  test('a delete', () => {
    const found = mutationOf('const row = { id: 1 } as Record<string, number>; delete row.id;', 'row');
    expect(found?.getText()).toBe('row.id');
  });

  test('a postfix increment', () => {
    const found = mutationOf('const row = { n: 1 }; row.n++;', 'row');
    expect(found?.getText()).toBe('row.n');
  });

  test('a prefix decrement', () => {
    const found = mutationOf('const row = { n: 1 }; --row.n;', 'row');
    expect(found?.getText()).toBe('row.n');
  });

  test('a write through a chain of aliases', () => {
    const found = mutationOf("const row = { id: 'w1' }; const a = row; const b = a; b.id = 'w2';", 'row');
    expect(found?.getText()).toBe('b.id');
  });

  test('a write to another object does not count', () => {
    expect(mutationOf('const row = { id: 1 }; const other = { id: 2 }; other.id = 3;', 'row')).toBeUndefined();
  });

  test('a bare reassignment of the binding is not a member write', () => {
    expect(mutationOf("let row = { id: 'w1' }; row = { id: 'w2' };", 'row')).toBeUndefined();
  });
});

test.describe('keyed mutators and the filter', () => {
  test('Object.defineProperty always counts without a filter', () => {
    const found = mutationOf("const row = { id: 'w1' }; Object.defineProperty(row, 'id', { get() { return 'w2'; } });", 'row');
    expect(found?.getText()).toContain('Object.defineProperty');
  });

  test('a keyed mutator naming a safe key is ignored by the filter', () => {
    expect(
      mutationOf("const attrs = { title: 'a' } as Record<string, string>; Object.defineProperty(attrs, 'data-testid', { value: 'x' });", 'attrs', attributeFilter),
    ).toBeUndefined();
  });

  test('a keyed mutator naming an unsafe key still counts', () => {
    const found = mutationOf("const attrs = { title: 'a' } as Record<string, string>; Object.defineProperty(attrs, 'title', { get() { return 'b'; } });", 'attrs', attributeFilter);
    expect(found?.getText()).toContain('Object.defineProperty');
  });

  test('Reflect.set with a safe key is ignored', () => {
    expect(mutationOf("const attrs = { title: 'a' } as Record<string, string>; Reflect.set(attrs, 'data-testid', 'x');", 'attrs', attributeFilter)).toBeUndefined();
  });

  test('a non-keyed mutator always counts even with a filter', () => {
    const found = mutationOf('const attrs = { title: "a" } as Record<string, string>; Object.assign(attrs, { title: "b" });', 'attrs', attributeFilter);
    expect(found?.getText()).toContain('Object.assign');
  });

  test('a member write to the policed key is ignored by the filter, another key is not', () => {
    expect(mutationOf("const attrs = { 'data-testid': 'x', title: 'a' } as Record<string, string>; attrs['data-testid'] = 'y';", 'attrs', attributeFilter)).toBeUndefined();
    expect(mutationOf("const attrs = { title: 'a' } as Record<string, string>; attrs.title = 'b';", 'attrs', attributeFilter)).toBeDefined();
  });

  test('a delete of a safe key is ignored by the filter', () => {
    expect(mutationOf("const attrs = { 'data-testid': 'x', title: 'a' } as Record<string, string>; delete attrs['data-testid'];", 'attrs', attributeFilter)).toBeUndefined();
  });

  test('Symbol.hasInstance as a property access is the unsafe key', () => {
    const code = 'class C {}\nObject.defineProperty(C, Symbol.hasInstance, { value: (v: unknown) => true });';
    // hasInstance is exactly what the filter refuses, so the write counts...
    expect(mutationOf(code, 'C', hasInstanceFilter)).toBeDefined();
    expect(mutationOf(code, 'C')).toBeDefined();
    // ...while an unrelated key is safe under the same filter.
    const other = "class C {}\nObject.defineProperty(C, 'tag', { value: 1 });";
    expect(mutationOf(other, 'C', hasInstanceFilter)).toBeUndefined();
  });

  test("Symbol['hasInstance'] as an element access is the same key", () => {
    const code = "class C {}\nObject.defineProperty(C, Symbol['hasInstance'], { value: (v: unknown) => true });";
    expect(mutationOf(code, 'C', hasInstanceFilter)).toBeDefined();
  });

  test('a const bound to the key literal resolves too', () => {
    const code = "class C {}\nconst key = 'hasInstance';\nObject.defineProperty(C, key, { value: (v: unknown) => true });";
    expect(mutationOf(code, 'C', hasInstanceFilter)).toBeDefined();
    const other = "class C {}\nconst key = 'tag';\nObject.defineProperty(C, key, { value: 1 });";
    expect(mutationOf(other, 'C', hasInstanceFilter)).toBeUndefined();
  });

  test('a post-declaration member write on a class counts', () => {
    const found = mutationOf('class C {}\nC.tag = 1 as never;', 'C');
    expect(found?.getText()).toBe('C.tag');
  });
});

test.describe('writes through local functions', () => {
  test('a function declaration the object is passed to', () => {
    const found = mutationOf("const row = { id: 'w1' }; function install(o: any) { o.id = 'w2'; } install(row);", 'row');
    expect(found?.getText()).toBe('install(row)');
  });

  test('an arrow assigned to a const', () => {
    const found = mutationOf("const row = { id: 'w1' }; const install = (o: any) => { Object.defineProperty(o, 'id', { get() { return 'w2'; } }); }; install(row);", 'row');
    expect(found?.getText()).toBe('install(row)');
  });

  test('a write through an alias of the parameter', () => {
    const found = mutationOf("const row = { id: 'w1' }; function install(o: any) { const c = o; c.id = 'w2'; } install(row);", 'row');
    expect(found?.getText()).toBe('install(row)');
  });

  test('a pass-through parameter to another mutating function', () => {
    const found = mutationOf('const row = { id: 1 }; function inner(o: any) { o.id = 2; } function outer(p: any) { inner(p); } outer(row);', 'row');
    expect(found?.getText()).toBe('outer(row)');
  });

  test('a destructured parameter fed by an object-literal shorthand', () => {
    const found = mutationOf('const box = { attrs: {} as Record<string, string> }; function apply({ box }: any) { box.attrs = {}; } apply({ box });', 'box');
    expect(found?.getText()).toBe('apply({ box })');
  });

  test('a destructured parameter fed by an object-literal property', () => {
    const found = mutationOf('const row = { id: 1 }; function apply(opts: any) { opts.box.id = 2; } apply({ box: row });', 'row');
    expect(found?.getText()).toBe('apply({ box: row })');
  });

  test('a local function that is never called with the object does not count', () => {
    expect(mutationOf('const row = { id: 1 }; const other = { id: 2 }; function install(o: any) { o.id = 3; } install(other);', 'row')).toBeUndefined();
  });
});

test.describe('writes through composed shapes', () => {
  // The JSX-spread polarity: a write counts unless its key is statically known
  // and is not the policed attribute.
  const spreadFilter: MutationFilter = { keyIsSafe: (key) => key !== undefined && key !== 'data-testid' };

  test('a write into the second parameter after a destructured first parameter keeps its argument position', () => {
    const found = mutationOf(
      "const attrs = { title: 'a' } as Record<string, string>; function decorate({ x, y }: any, dst: Record<string, string>) { dst['data-testid'] = 'v'; } decorate({ x: 1, y: 2 }, attrs);",
      'attrs',
      spreadFilter,
    );
    expect(found?.getText()).toBe('decorate({ x: 1, y: 2 }, attrs)');
  });

  test('a write into the second parameter after an empty destructured first parameter', () => {
    const found = mutationOf(
      "const attrs = {} as Record<string, string>; function decorate({}: any, dst: Record<string, string>) { dst[key] = 'v'; } const key = 'data-testid'; decorate({}, attrs);",
      'attrs',
      spreadFilter,
    );
    expect(found?.getText()).toBe('decorate({}, attrs)');
  });

  test('a named function expression called through its variable binding resolves to the body', () => {
    const found = mutationOf(
      "const attrs = {} as Record<string, string>; const decorate = function named(dst: Record<string, string>) { dst['data-testid'] = 'v'; }; decorate(attrs);",
      'attrs',
      spreadFilter,
    );
    expect(found?.getText()).toBe('decorate(attrs)');
  });

  test('a computed-key write through a shorthand holder member reaches the spread object', () => {
    const found = mutationOf(
      "const attrs = { title: 'a' } as Record<string, string>; const holder = { attrs }; const key = 'data-testid'; holder.attrs[key] = 'v';",
      'attrs',
      spreadFilter,
    );
    expect(found?.getText()).toBe('holder.attrs[key]');
  });

  test('a named write through a shorthand holder member is safe under the spread filter', () => {
    expect(
      mutationOf(
        "const attrs = { title: 'a' } as Record<string, string>; const holder = { attrs }; holder.attrs.title = 'b';",
        'attrs',
        spreadFilter,
      ),
    ).toBeUndefined();
  });

  test('replacing the holder member is not a write into the shorthand target object', () => {
    // `box.attrs = …` writes box's property; the binding `attrs` still holds
    // the object a `{...attrs}` spread reads.
    expect(
      mutationOf(
        'const attrs = { title: \'a\' } as Record<string, string>; const box = { attrs }; box.attrs = { title: \'b\' };',
        'attrs',
        spreadFilter,
      ),
    ).toBeUndefined();
  });

  test('a mutator through a shorthand holder member reaches the target object', () => {
    const found = mutationOf(
      "const row = { id: 'w1' }; const holder = { row }; Object.defineProperty(holder.row, 'id', { get() { return 'w2'; } });",
      'row',
    );
    expect(found?.getText()).toContain('Object.defineProperty');
  });
});

test.describe('statically known keys in other literal forms', () => {
  test('a numeric literal key', () => {
    const found = mutationOf('const row = { 0: "a" } as Record<number, string>; row[0] = "b";', 'row');
    expect(found?.getText()).toBe('row[0]');
  });

  test('a no-substitution template key', () => {
    const found = mutationOf("const row = { id: 'a' } as Record<string, string>; row[`id`] = 'b';", 'row');
    expect(found?.getText()).toBe('row[`id`]');
  });

  test('a numeric key to a keyed mutator with a safe-key filter', () => {
    expect(
      mutationOf('const row = { 0: "a" } as Record<number, string>; Object.defineProperty(row, 0, { value: "b" });', 'row', {
        keyIsSafe: (key) => key === '0',
      }),
    ).toBeUndefined();
  });
});

test.describe('rest parameters', () => {
  /** The JSX-spread filter: a statically named, non-policed key is safe. */
  const spreadLikeFilter: MutationFilter = { keyIsSafe: (key) => key !== undefined && key !== 'data-testid' };

  test('a write into items[1] reaches the argument passed at index 1', () => {
    const found = mutationOf(
      "const key = ['data', 'testid'].join('-'); function decorate(...items: Record<string, string>[]) { items[1][key] = 'rest-marker'; } const attrs: Record<string, string> = { title: 'a' }; decorate({}, attrs);",
      'attrs',
      spreadLikeFilter,
    );
    expect(found?.getText()).toBe('decorate({}, attrs)');
  });

  test('a write into items[0] reaches the argument passed at index 0', () => {
    const found = mutationOf(
      "const key = 'data-testid'; function decorate(...items: Record<string, string>[]) { items[0][key] = 'm'; } const attrs: Record<string, string> = { title: 'a' }; decorate(attrs, {});",
      'attrs',
      spreadLikeFilter,
    );
    expect(found?.getText()).toBe('decorate(attrs, {})');
  });

  test('a write into items[1] with a static safe key does not count under the filter', () => {
    expect(
      mutationOf(
        "function decorate(...items: Record<string, string>[]) { items[1].title = 'x'; } const attrs: Record<string, string> = { title: 'a' }; decorate({}, attrs);",
        'attrs',
        spreadLikeFilter,
      ),
    ).toBeUndefined();
  });

  test('a write into an element counts without a filter even for a safe key', () => {
    const found = mutationOf(
      "function decorate(...items: Record<string, string>[]) { items[1].title = 'x'; } const attrs: Record<string, string> = { title: 'a' }; decorate({}, attrs);",
      'attrs',
    );
    expect(found?.getText()).toBe('decorate({}, attrs)');
  });

  test('replacing an element (items[1] = …) is not a write into the element object', () => {
    expect(
      mutationOf(
        "function decorate(...items: Record<string, string>[]) { items[1] = { title: 'x' }; } const attrs: Record<string, string> = { title: 'a' }; decorate({}, attrs);",
        'attrs',
        spreadLikeFilter,
      ),
    ).toBeUndefined();
  });

  test('a mutator on items[1] reaches the second argument', () => {
    const found = mutationOf(
      "function decorate(...items: any[]) { Object.defineProperty(items[1], 'id', { get() { return 'w2'; } }); } const row = { id: 'w1' }; decorate({}, row);",
      'row',
    );
    expect(found?.getText()).toBe('decorate({}, row)');
  });
});
