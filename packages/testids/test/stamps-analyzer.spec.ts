/**
 * Cross-stamp validation of the macro analyzer: one semantic path has exactly
 * one declaration site, and a leaf cannot also be a branch of another stamp.
 * The CLI exercises both through `generate --macro`; these in-process cases
 * keep the analyzer itself covered when the child-process dumps are partial.
 */

import { test, expect } from '@playwright/test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import { analyzeStamps, dedupeStamps, validateStamps, type StampRecord } from '../lib/cli/stamps';

const stamp = (path: string, location: string): StampRecord => ({ path, dynamic: false, location });

test('a duplicated path reports the second site and both locations', () => {
  const diagnostics = validateStamps([stamp('watchlist.root', 'src/A.tsx:1:1'), stamp('watchlist.root', 'src/B.tsx:2:2')]);
  expect(diagnostics).toHaveLength(1);
  expect(diagnostics[0].code).toBe('DUPLICATE_PATH');
  expect(diagnostics[0].location).toContain('src/B.tsx');
  expect(diagnostics[0].related).toContain('src/A.tsx');
});

test('a leaf and a branch of the same path are refused in both declaration orders', () => {
  const branchFirst = validateStamps([stamp('watchlist', 'src/A.tsx:1:1'), stamp('watchlist.root', 'src/B.tsx:2:2')]);
  expect(branchFirst.map((diagnostic) => diagnostic.code)).toContain('LEAF_AND_GROUP');
  expect(branchFirst[0].related).toContain('src/A.tsx');
  const leafFirst = validateStamps([stamp('watchlist.root', 'src/B.tsx:2:2'), stamp('watchlist', 'src/A.tsx:1:1')]);
  expect(leafFirst.map((diagnostic) => diagnostic.code)).toContain('LEAF_AND_GROUP');
  expect(leafFirst[0].related).toContain('src/A.tsx');
});

test('unique paths produce no diagnostics', () => {
  expect(validateStamps([stamp('watchlist.root', 'src/A.tsx:1:1'), stamp('watchlist.row', 'src/B.tsx:2:2')])).toEqual([]);
});

/** Analyzes one TSX module through a real TS program (checker included). */
const analyze = (code: string): ReturnType<typeof analyzeStamps> => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-analyzer-'));
  try {
    const file = join(dir, 'App.tsx');
    writeFileSync(file, code);
    const program = ts.createProgram([file], {
      jsx: ts.JsxEmit.ReactJSX,
      strict: true,
      skipLibCheck: true,
      noEmit: true,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
    });
    return analyzeStamps(ts, program.getSourceFile(file)!, program.getTypeChecker(), file, 'data-testid');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const codes = (code: string): string[] => analyze(code).diagnostics.map((diagnostic) => diagnostic.code);

test.describe('a key must be initialized when the stamp runs', () => {
  test('a default parameter may read only parameters declared BEFORE it', () => {
    const after = `export function App(view = <div {...testIdProps("watchlist.root", rowId)}>Hi</div>, rowId = "AAPL") { return view; }`;
    expect(codes(after)).toEqual(['MACRO_KEY_BINDING']);
    expect(analyze(after).diagnostics[0].message).toMatch(/temporal dead zone/);
    // The same shape in the legal order is a valid stamp.
    const before = `export function App(rowId = "AAPL", view = <div {...testIdProps("watchlist.root", rowId)}>Hi</div>) { return view; }`;
    expect(codes(before)).toEqual([]);
  });

  test('a stamp inside the initializer of its own const reads a dead binding', () => {
    expect(codes(`export const view = <div {...testIdProps("a.b", view)}>x</div>;`)).toEqual(['MACRO_KEY_BINDING']);
    // A const that finished evaluating is fine.
    expect(codes(`export function A() { const key = "AAPL"; return <div {...testIdProps("a.b", key)}>x</div>; }`)).toEqual([]);
  });

  test('a const in the same branch or an enclosing block is live', () => {
    // Same `switch` clause, after the declaration: the initializer ran.
    expect(codes(`export function A({ mode }: { mode: number }) { switch (mode) { case 0: { const rowId = String(mode); return <div {...testIdProps("a.b", rowId)}>x</div>; } } return null; }`)).toEqual([]);
    // Enclosing block, before the statement that reaches the stamp.
    expect(codes(`export function B({ flag }: { flag: boolean }) { const rowId = String(flag); if (flag) { return <div {...testIdProps("a.c", rowId)}>x</div>; } return null; }`)).toEqual([]);
  });

  test('a key from another switch branch is not initialized on this path', () => {
    // The initializer of the `case 0` const ended earlier in the text, and the
    // path that reaches the stamp never ran it: tsc reports TS2454 here.
    const branched = `export function App({ mode }: { mode: number }) { switch (mode) { case 0: { const rowId = String(Date.now()); void rowId; break; } case 1: return <main {...testIdProps("watchlist.row", rowId)}>Hello</main>; } return null; }`;
    expect(codes(branched)).toEqual(['MACRO_KEY_BINDING']);
    // The same key without the branch: a statement-level const before the return.
    expect(codes(`export function App2({ mode }: { mode: number }) { const rowId = String(mode); return <main {...testIdProps("watchlist.row", rowId)}>Hello</main>; }`)).toEqual([]);
  });

  test('a for-of binding is initialized by its own iteration only', () => {
    expect(codes(`export function B({ keys }: { keys: string[] }) { const rows: unknown[] = []; for (const rowId of keys) { rows.push(<li {...testIdProps("a.row", rowId)}>{rowId}</li>); } return rows; }`)).toEqual([]);
    // Outside its loop the binding does not exist at all.
    expect(codes(`export function C({ keys }: { keys: string[] }) { for (const rowId of keys) { void rowId; } return <div {...testIdProps("a.b", rowId)}>x</div>; }`)).toEqual(['MACRO_KEY_BINDING']);
  });

  test('the right-hand side of for-of runs before the binding exists', () => {
    // The stamp sits in the iterable expression, which is evaluated BEFORE the
    // first iteration binding: the text says "inside the loop", control flow
    // says "before rowId exists" (the browser throws at render time).
    const header = `export function App() { for (const rowId of ([<b {...testIdProps("watchlist.row", rowId)} />], ["AAPL"])) { return <main>{rowId}</main>; } return null; }`;
    expect(codes(header)).toEqual(['MACRO_KEY_BINDING']);
    // The same stamp in the body is the supported form.
    const body = `export function App2({ keys }: { keys: string[] }) { const rows: unknown[] = []; for (const rowId of keys) { rows.push(<b {...testIdProps("watchlist.row", rowId)} />); } return rows; }`;
    expect(codes(body)).toEqual([]);
  });

  test('a template-literal key type is a string', () => {
    expect(codes('type RowId = `bk-${string}`;\nexport function A({ rowId }: { rowId: RowId }) { return <div {...testIdProps("a.b", rowId)}>x</div>; }')).toEqual([]);
  });
});

test.describe('valid string keys the analyzer used to reject', () => {
  test('a destructured local const is a local const', () => {
    const code = `export function A({ row }: { row: { id: string } }) { const { id } = row; return <div {...testIdProps("a.b", id)}>x</div>; }`;
    expect(codes(code)).toEqual([]);
    expect(analyze(code).stamps).toEqual([expect.objectContaining({ path: 'a.b', dynamic: true })]);
  });

  test('a branded string parameter is string-compatible', () => {
    const code = `type RowId = string & { readonly __rowId: unique symbol };
export function A({ rowId }: { rowId: RowId }) { return <div {...testIdProps("a.b", rowId)}>x</div>; }`;
    expect(codes(code)).toEqual([]);
  });

  test('the negative type checks stay: any, unknown, number and string | undefined', () => {
    expect(codes(`export function A({ id }: any) { return <div {...testIdProps("a.b", id)}>x</div>; }`)).toEqual(['MACRO_KEY_TYPE']);
    expect(codes(`export function A({ id }: { id: unknown }) { return <div {...testIdProps("a.b", id)}>x</div>; }`)).toEqual(['MACRO_KEY_TYPE']);
    expect(codes(`export function A({ id }: { id: number }) { return <div {...testIdProps("a.b", id)}>x</div>; }`)).toEqual(['MACRO_KEY_TYPE']);
    expect(codes(`export function A({ id }: { id: string | undefined }) { return <div {...testIdProps("a.b", id)}>x</div>; }`)).toEqual(['MACRO_KEY_TYPE']);
  });
});

test.describe('the policed attribute is compared the way the DOM compares it', () => {
  test('a JSX attribute in any case is RAW_ATTRIBUTE', () => {
    expect(codes(`export const A = () => <b DATA-TESTID="old">x</b>;`)).toEqual(['RAW_ATTRIBUTE']);
    expect(codes(`export const A = () => <b Data-TestId="old" {...testIdProps("a.b")}>x</b>;`)).toEqual(['RAW_ATTRIBUTE']);
  });

  test('a statically readable spread key is RAW_ATTRIBUTE; a DOM spread must be provable', () => {
    const constBound = `const props = { "data-testid": "old" };
export const A = () => <main {...props} {...testIdProps("a.root")}>x</main>;`;
    expect(codes(constBound)).toEqual(['RAW_ATTRIBUTE']);
    expect(codes(`export const A = () => <main {...{ 'DATA-TESTID': 'old' }} {...testIdProps("a.root")}>x</main>;`)).toEqual(['RAW_ATTRIBUTE']);
    // Nested spread inside the literal is followed too.
    expect(codes(`const inner = { 'data-testid': 'old' };
export const A = () => <main {...{ title: 'safe', ...inner }} {...testIdProps("a.root")}>x</main>;`)).toEqual(['RAW_ATTRIBUTE']);
    // A literal with only ordinary keys is provably safe and keeps working.
    expect(codes(`const props = { title: 'safe' };
export const A = () => <main {...props} {...testIdProps("a.root")}>x</main>;`)).toEqual([]);
    // An opaque spread on a DOM element can carry the attribute under a key no
    // scan can see, so it is refused there - and stays legal on a component.
    expect(codes(`export const A = (p: object) => <main {...p} {...testIdProps("a.root")}>x</main>;`)).toEqual(['UNSAFE_SPREAD']);
    expect(codes(`const Card = (p: object) => null;
export const A = (p: object) => <Card {...p} />;`)).toEqual([]);
  });
});

  test('transparent TS wrappers and nested helper spreads', () => {
    // `as` / `!` wrappers are unwrapped before the spread is judged.
    expect(codes(`export const A = (rest: object) => <article {...(rest as Record<string, unknown>)}>x</article>;`)).toEqual(['UNSAFE_SPREAD']);
    expect(codes(`export const A = (rest?: object) => <article {...rest!}>x</article>;`)).toEqual(['UNSAFE_SPREAD']);
    // A computed key that is not even an identifier cannot be read.
    expect(codes(`export const A = () => <article {...{ ['a' + 'b']: 'x', ...{ title: 't' } }}>x</article>;`)).toEqual(['RAW_ATTRIBUTE']);
  });

  test('a helper call nested in a spread literal is the verified form', () => {
    expect(codes(`import { omitTestIdAttribute } from '@playwright-elements/testids';
export const A = (rest: object) => <article {...{ title: 'safe', ...omitTestIdAttribute(rest) }}>x</article>;`)).toEqual([]);
    // ... while a nested opaque hole in the same literal is not.
    expect(codes(`export const A = (rest: object) => <article {...{ title: 'safe', ...rest }}>x</article>;`)).toEqual(['UNSAFE_SPREAD']);
  });


  test('the verified helper is recognized through an import, a namespace and an alias', () => {
    // A named import from the package (the documented form).
    expect(codes(`import { omitTestIdAttribute } from '@playwright-elements/testids/strippable';
export const A = (rest: object) => <article {...omitTestIdAttribute(rest)}>x</article>;`)).toEqual([]);
    // A namespace import used as a property access.
    expect(codes(`import * as ids from '@playwright-elements/testids';
export const A = (rest: object) => <article {...ids.omitTestIdAttribute(rest)}>x</article>;`)).toEqual([]);
    // An aliased named import.
    expect(codes(`import { omitTestIdAttribute as strip } from '@playwright-elements/testids';
export const A = (rest: object) => <article {...strip(rest)}>x</article>;`)).toEqual([]);
    // A local function that merely spells the name is NOT the helper.
    expect(codes(`function omitTestIdAttribute(p: object): object { return p; }
export const A = (rest: object) => <article {...omitTestIdAttribute(rest)}>x</article>;`)).toEqual(['UNSAFE_SPREAD']);
  });

test.describe('dedupeStamps: one declaration site, however often it is analyzed', () => {
  test('collapses identical path+location records and keeps real duplicates', () => {
    const once = stamp('watchlist.root', 'src/A.tsx:3:7');
    expect(dedupeStamps([once, { ...once }])).toHaveLength(1);
    expect(dedupeStamps([once, stamp('watchlist.root', 'src/B.tsx:3:7')])).toHaveLength(2);
  });

  test('a shared file analyzed by two subprojects produces no DUPLICATE_PATH', () => {
    const shared = [stamp('watchlist.root', 'shared/ids.tsx:1:1'), stamp('watchlist.row', 'shared/ids.tsx:2:2')];
    expect(validateStamps(dedupeStamps([...shared, ...shared]))).toEqual([]);
    // Two independent declarations still fail.
    const duplicated = validateStamps(dedupeStamps([stamp('watchlist.root', 'src/A.tsx:1:1'), stamp('watchlist.root', 'src/B.tsx:1:1')]));
    expect(duplicated.map((diagnostic) => diagnostic.code)).toEqual(['DUPLICATE_PATH']);
  });
});

test.describe('the analyzer paths the gate measures in-process', () => {
  // These shapes are also built end to end in macro-vite.spec.ts; keeping them
  // in-process here is what puts lib/cli/stamps.js under the CLI ratchet, and it
  // pins the exact diagnostic code for each rejected form.
  test('every rejected stamp position and argument form', () => {
    // Two stamps also mean the first one is not the last spread: both diagnostics fire.
    expect(codes(`export const A = () => <div {...testIdProps('a.one')} {...testIdProps('a.two')}>x</div>;`)).toContain('MACRO_MULTIPLE');
    expect(codes(`const p = testIdProps;\nexport const A = () => <div {...p('a.b')}>x</div>;`)).toContain('MACRO_ALIAS');
    expect(codes(`export function A(testIdProps: unknown) { return <div {...testIdProps('a.b')}>x</div>; }`)).toContain('MACRO_SHADOWED');
    expect(codes(`const p = testIdProps('a.b');\nexport const A = () => <div {...p}>x</div>;`)).toContain('MACRO_CALL_POSITION');
    expect(codes(`const Foo = (p: object) => null;\nexport const A = () => <Foo {...testIdProps('a.b')} />;`)).toEqual(['MACRO_NON_DOM']);
    expect(codes(`export const A = (p: object) => <div {...testIdProps('a.b')} {...p}>x</div>;`)).toContain('MACRO_NOT_LAST');
    expect(codes(`export const A = () => <div {...testIdProps()}>x</div>;`)).toEqual(['MACRO_NO_ARGUMENTS']);
    expect(codes(`export const A = () => <div {...testIdProps('a.b', 'k', 'x')}>x</div>;`)).toEqual(['MACRO_TOO_MANY_ARGUMENTS']);
    expect(codes(`const p = 'a.b';\nexport const A = () => <div {...testIdProps(p)}>x</div>;`)).toEqual(['MACRO_PATH_NOT_LITERAL']);
    expect(codes(`export const A = () => <div {...testIdProps('A.B')}>x</div>;`)).toEqual(['MACRO_INVALID_PATH']);
    expect(codes(`export function A({ row }: { row: { id: string } }) { return <div {...testIdProps('a.b', row.id)}>x</div>; }`)).toEqual(['MACRO_KEY_FORM']);
  });

  test('a keyed stamp without a checker is MACRO_ANALYSIS, never a silent pass', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pe-analyzer-nochecker-'));
    const file = join(dir, 'App.tsx');
    try {
      writeFileSync(file, `export function A({ id }: { id: string }) { return <div {...testIdProps('a.b', id)}>x</div>; }`);
      const sourceFile = ts.createSourceFile(file, `export function A({ id }: { id: string }) { return <div {...testIdProps('a.b', id)}>x</div>; }`, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
      const result = analyzeStamps(ts, sourceFile, undefined, file, 'data-testid');
      expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(['MACRO_ANALYSIS']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('spread keys the analysis can read: computed, numeric, accessor, nested, as-const', () => {
    expect(codes(`export const A = () => <main {...{ ['data-testid']: 'old' }} {...testIdProps("a.root")}>x</main>;`)).toEqual(['RAW_ATTRIBUTE']);
    expect(codes(`export const A = () => <main {...{ 1: 'x', 'data-testid': 'old' }} {...testIdProps("a.root")}>x</main>;`)).toEqual(['RAW_ATTRIBUTE']);
    expect(codes(`export const A = () => <main {...{ get 'data-testid'() { return 'old'; } }} {...testIdProps("a.root")}>x</main>;`)).toEqual(['RAW_ATTRIBUTE']);
    expect(codes(`const inner = { 'data-testid': 'old' };\nexport const A = () => <main {...{ ...inner }} {...testIdProps("a.root")}>x</main>;`)).toEqual(['RAW_ATTRIBUTE']);
    expect(codes(`const props = { 'data-testid': 'old' } as const;\nexport const A = () => <main {...props} {...testIdProps("a.root")}>x</main>;`)).toEqual(['RAW_ATTRIBUTE']);
  });

  test('a DOM spread the analysis cannot prove is never a silent pass', () => {
    // A nested opaque hole inside an otherwise readable literal.
    expect(codes(`export const A = (attrs: object) => <main {...{ title: 'safe', ...attrs }} {...testIdProps("a.root")}>x</main>;`)).toEqual(['UNSAFE_SPREAD']);
    // A `let` binding is not what the element renders.
    expect(codes(`let props = { 'data-testid': 'old' };
export const A = () => <main {...props} {...testIdProps("a.root")}>x</main>;`)).toEqual(['UNSAFE_SPREAD']);
    // A parameter carrying props.
    expect(codes(`export const A = ({ props }: { props: object }) => <main {...props} {...testIdProps("a.root")}>x</main>;`)).toEqual(['UNSAFE_SPREAD']);
    // A key built at runtime: the name itself only exists at render time.
    const computed = `const attr = ['data', 'testid'].join('-');
const props = { [attr]: 'runtime-marker' };
export const A = () => <main {...props} {...testIdProps("a.root")}>x</main>;`;
    expect(codes(computed)).toEqual(['RAW_ATTRIBUTE']);
    expect(analyze(computed).diagnostics[0].message).toMatch(/computed at runtime/);
    // A const key the checker can read is the attribute: still refused.
    expect(codes(`const KEY = 'data-testid';
export const A = () => <main {...{ [KEY]: 'old' }} {...testIdProps("a.root")}>x</main>;`)).toEqual(['RAW_ATTRIBUTE']);
  });

  test('a write into a spread object after its declaration decides what renders', () => {
    // Through an alias, under a key built at runtime: the literal the object
    // started as is not evidence of what the element spreads.
    const alias = `const props: Record<string, string> = { title: "safe" };
const alias = props;
alias[["data", "testid"].join("-")] = "via-alias";
export const A = () => <main {...props} {...testIdProps("watchlist.root")}>Hello</main>;`;
    expect(codes(alias)).toEqual(['UNSAFE_SPREAD']);
    expect(analyze(alias).diagnostics[0].message).toMatch(/writes into an object/);
    // A statically named ordinary key cannot introduce the policed attribute.
    expect(codes(`const props = { title: 'safe' };
props.title = 'changed';
export const A = () => <main {...props} {...testIdProps("a.root")}>x</main>;`)).toEqual([]);
    // A statically named reserved key does, in any case spelling.
    expect(codes(`const props: Record<string, string> = { title: 'safe' };
props['DATA-TESTID'] = 'old';
export const A = () => <main {...props} {...testIdProps("a.root")}>x</main>;`)).toEqual(['RAW_ATTRIBUTE']);
    // Object.assign cannot be read key by key, so it is not provable.
    expect(codes(`const props = { title: 'safe' };
Object.assign(props, { title: 'x' });
export const A = () => <main {...props} {...testIdProps("a.root")}>x</main>;`)).toEqual(['UNSAFE_SPREAD']);
  });

  test('only the one-argument forwarding helper is the verified spread', () => {
    const helper = (args: string) => `import { omitTestIdAttribute } from '@playwright-elements/testids/strippable';
export const A = (p: object) => <main {...omitTestIdAttribute(${args})} {...testIdProps("a.root")}>x</main>;`;
    expect(codes(helper('p'))).toEqual([]);
    // An explicit attribute or strip argument is not rewritten by the adapter,
    // so it can keep the attribute in production: refused, not trusted.
    expect(codes(helper('p, undefined, false'))).toEqual(['UNSAFE_SPREAD']);
    expect(codes(helper(`p, 'data-testid'`))).toEqual(['UNSAFE_SPREAD']);
    // The documented one-argument form nested in a readable literal is fine.
    expect(codes(`import { omitTestIdAttribute } from '@playwright-elements/testids/strippable';
export const A = (p: object) => <main {...{ title: 'safe', ...omitTestIdAttribute(p) }} {...testIdProps("a.root")}>x</main>;`)).toEqual([]);
  });
});
