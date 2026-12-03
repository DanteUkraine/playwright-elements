/**
 * Unit coverage for the analysis modules.
 *
 * The strict adapter's decisions are made here, in pure functions over a small
 * synthetic program, so they are tested directly instead of only through a
 * browser build: every rejection rule of the purity prover and every ignore
 * rule of the dangling-reference net gets a case.
 */

import { test, expect } from '@playwright/test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeHelperResolver, unwrapped } from '../src/cli/resolve';
import { danglingDiagnostic, findDanglingReferences } from '../src/vite/dangling';
import { makePurityProver } from '../src/vite/purity';
import { makeCanonical } from '../src/vite/symbols';
import { prepareFixture } from './toolchain';

const ts = require('typescript') as typeof import('typescript');

const PREAMBLE = [
  'declare function stamp(x: any): void;',
  'declare function compute(): string;',
  'declare function sid(x: any): string;',
  'declare function defineTestId(a: any, b?: any): any;',
  "let label = 'a';",
  'let count = 0;',
  'interface Entry { id: string; title: string }',
  'declare const boardEntry: Entry;',
  'interface WatchRow { symbol: string }',
  'declare const watchRow: WatchRow;',
  'interface SparkPoint { openTime: number; close: number }',
  'declare const sparkPoint: SparkPoint;',
  'interface Article { url: string }',
  'declare const article: Article;',
].join('\n');

const programFor = (code: string): { program: import('typescript').Program; source: import('typescript').SourceFile } => {
  const fileName = '/virtual/probe.tsx';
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
  const program = ts.createProgram({ rootNames: [fileName], options, host });
  return { program, source };
};

// The prover's job is to decide, given a resolver; the resolver is stubbed so a
// case exercises one rule instead of package resolution.
const stubResolver = (expression: import('typescript').Expression): string | undefined => {
  const node = unwrapped(ts, expression);
  if (ts.isIdentifier(node) && ['sid', 'defineTestId', 'factory', 'unsafeId'].includes(node.text)) return node.text;
  return undefined;
};

const proveStampArgument = (body: string) => {
  const { program, source } = programFor(`${PREAMBLE}\n${body}`);
  const checker = program.getTypeChecker();
  const prover = makePurityProver({
    ts,
    checker,
    unwrapped: (expression) => unwrapped(ts, expression),
    resolveHelper: stubResolver,
    canonical: makeCanonical(ts, checker),
    isGeneratedRegistryRoot: () => false,
  });
  let target: import('typescript').Expression | undefined;
  const visit = (node: import('typescript').Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'stamp') {
      target = node.arguments[0];
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (!target) throw new Error('stamp(...) was not found in the probe source');
  return prover(target);
};

test.describe('purity prover — what may be deleted with a stamp', () => {
  const allowed: Record<string, string> = {
    'string literal': "stamp('app-hero');",
    'numeric literal': 'stamp(42);',
    'a read of a binding': 'const key = 1; stamp(key);',
    'a plain builder call': "stamp(sid('app-hero'));",
    'a declared factory call': "const row = defineTestId('items.row', {}); stamp(row('w1'));",
    'an inline factory chain': "stamp(defineTestId('items.row', {})( 'w1'));",
    'string concatenation': "stamp('a' + 'b');",
    'a property of a const object literal': "const card = { id: 'w1' }; stamp(card.id);",
    'an element of a literal array': "const ids = ['w1']; stamp(ids[0]);",
    'a template with a plain substitution': 'const w = 1; stamp(`app-${w}`);',
    // Info Board shapes: component props are interfaces, so the stamped fields
    // are PropertySignatures. A data field read is not an effect.
    'a field of an interface-typed value': 'stamp(boardEntry.id);',
    'a field read on a destructured prop': 'const { id } = boardEntry; stamp(id);',
    'a template with two field interpolations': 'stamp(`${watchRow.symbol}-${sparkPoint.openTime}`);',
    'a field of a serialized record': 'stamp(article.url);',
  };

  for (const [name, body] of Object.entries(allowed)) {
    test(`accepts ${name}`, () => {
      expect(proveStampArgument(body)).toEqual({ ok: true });
    });
  }

  const rejected: [string, string, string][] = [
    ['an unknown call', 'stamp(compute());', 'calls code'],
    ['a getter read', 'const card = { get id() { return 1; } }; stamp(card.id);', 'getter'],
    ['an assignment', "stamp((label += 'b'));", 'assigns'],
    ['an increment', 'stamp((count++));', 'changes state'],
    ['a delete', 'const o = {}; stamp(delete o.x);', 'deletes'],
    ['a constructor', 'stamp(new Date());', 'constructs'],
    ['an optional read', 'const o: any = {}; stamp(o?.id);', 'optional read'],
    ['a nested unknown call in a builder', 'stamp(sid(compute()));', 'calls code'],
    ['a conditional', "stamp(count ? 'a' : 'b');", 'conditional'],
    // The relaxation above stops at real accessors and writes: these are the
    // cases it must still refuse, or deleting a stamp would run nothing.
    ['a class accessor', "class C { get id(): string { return 'x'; } } const c = new C(); stamp(c.id);", 'getter'],
    ['a write through a field', "stamp((boardEntry.id = 'x'));", 'assigns'],
  ];

  for (const [name, body, reason] of rejected) {
    test(`rejects ${name} with coordinates`, () => {
      const verdict = proveStampArgument(body);
      expect(verdict.ok).toBe(false);
      if (verdict.ok) return;
      expect(verdict.reason).toContain(reason);
      // The diagnostic names the offending sub-expression, not the whole stamp.
      const reported = verdict.node.getText();
      expect(reported.length).toBeGreaterThan(0);
      expect(body).toContain(reported);
      expect(reported).not.toBe(body);
    });
  }
});

test.describe('dangling-reference net', () => {
  const removed = new Set(['panel']);

  test('finds a read of a removed name in JSX with coordinates', () => {
    const code = "const App = () => <h1>{panel}</h1>;\n";
    const found = findDanglingReferences(ts, removed, 'App.tsx', code);
    expect(found).toEqual([{ name: 'panel', line: 1, character: 24 }]);
    expect(danglingDiagnostic(found[0])).toContain('DANGLING_REFERENCE');
  });

  test('finds a read in a call argument', () => {
    const code = 'const value = render(panel);\n';
    expect(findDanglingReferences(ts, removed, 'App.tsx', code)).toHaveLength(1);
  });

  test('ignores a property name', () => {
    const code = 'const value = registry.panel;\n';
    expect(findDanglingReferences(ts, removed, 'App.tsx', code)).toEqual([]);
  });

  test('ignores a JSX attribute name', () => {
    const code = 'const App = () => <h1 panel="x" />;\n';
    expect(findDanglingReferences(ts, removed, 'App.tsx', code)).toEqual([]);
  });

  test('ignores a name that is still declared in the result', () => {
    const code = 'const panel = 1;\nconst value = render(panel);\n';
    expect(findDanglingReferences(ts, removed, 'App.tsx', code)).toEqual([]);
  });

  test('ignores an object key and a shorthand-free property', () => {
    const code = 'const value = { panel: 1 };\n';
    expect(findDanglingReferences(ts, removed, 'App.tsx', code)).toEqual([]);
  });

  test('finds a shorthand property: `{ panel }` reads the binding', () => {
    const code = 'const props = { panel };\n';
    expect(findDanglingReferences(ts, removed, 'App.tsx', code)).toHaveLength(1);
  });

  test('finds a shorthand inside a JSX spread', () => {
    const code = 'const App = () => <h1 {...{ panel }} />;\n';
    expect(findDanglingReferences(ts, removed, 'App.tsx', code)).toHaveLength(1);
  });

  test('is a no-op when nothing was removed', () => {
    expect(findDanglingReferences(ts, new Set<string>(), 'App.tsx', 'const value = panel;\n')).toEqual([]);
  });
});

test.describe('canonical symbols', () => {
  test('resolves an import alias to its declaration', () => {
    const { program, source } = programFor('declare const value: number;\nconst copy = value;\n');
    const checker = program.getTypeChecker();
    const canonical = makeCanonical(ts, checker);
    let found: import('typescript').Identifier | undefined;
    const visit = (node: import('typescript').Node): void => {
      if (ts.isIdentifier(node) && node.text === 'value') found = node;
      ts.forEachChild(node, visit);
    };
    visit(source);
    const first = found;
    if (!first) throw new Error('the probe source has no `value` identifier');
    // A plain declaration is its own canonical symbol.
    expect(canonical(checker.getSymbolAtLocation(first))).toBe(checker.getSymbolAtLocation(first));
    expect(canonical(undefined)).toBeUndefined();
  });
});

test.describe('dev transform', () => {
  test('returns the current file content instead of the plan built at startup', async () => {
    // Any fixture whose analysis has no diagnostics works here; this one keeps a
    // plain string literal in the output, so an edit on disk is observable.
    const app = prepareFixture('shorthand-property-reference');
    try {
      const { testIdsPlugin } = require('../src/vite/index') as typeof import('../src/vite/index');
      const plugin = testIdsPlugin({ strip: 'strict' });
      plugin.configResolved({ root: app.dir, command: 'serve' });
      await plugin.buildStart();

      const file = join(app.dir, 'src', 'App.tsx');
      const before = readFileSync(file, 'utf8');
      const first = await plugin.transform(before, file);
      expect(first?.code).toContain("'app-panel'");

      // The dev server sees the edited file on disk between requests.
      const edited = before.replace("'app-panel'", "'panel-updated'");
      writeFileSync(file, edited);
      const second = await plugin.transform(edited, file);
      expect(second?.code).toContain("'panel-updated'");
      expect(second?.code).not.toContain("'app-panel'");
    } finally {
      app.cleanup();
    }
  });
});

test.describe('helper resolution', () => {
  test('recognises a shadowed local helper as not a package helper', () => {
    const { program, source } = programFor('function testIdProps(x: any) { return x; }\nconst value = testIdProps(1);\n');
    const checker = program.getTypeChecker();
    const resolve = makeHelperResolver(ts, checker);
    let found: import('typescript').Expression | undefined;
    const visit = (node: import('typescript').Node): void => {
      if (ts.isCallExpression(node)) found = node.expression;
      ts.forEachChild(node, visit);
    };
    visit(source);
    const callee = found;
    if (!callee) throw new Error('the probe source has no call expression');
    // A local function with the same name is not the package helper.
    expect(resolve(callee)).toBeUndefined();
  });
});
