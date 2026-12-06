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

  test('a statically readable spread key is RAW_ATTRIBUTE; opaque forwarding is not', () => {
    const constBound = `const props = { "data-testid": "old" };
export const A = () => <main {...props} {...testIdProps("a.root")}>x</main>;`;
    expect(codes(constBound)).toEqual(['RAW_ATTRIBUTE']);
    expect(codes(`export const A = () => <main {...{ 'DATA-TESTID': 'old' }} {...testIdProps("a.root")}>x</main>;`)).toEqual(['RAW_ATTRIBUTE']);
    // Nested spread inside the literal is followed too.
    expect(codes(`const inner = { 'data-testid': 'old' };
export const A = () => <main {...{ title: 'safe', ...inner }} {...testIdProps("a.root")}>x</main>;`)).toEqual(['RAW_ATTRIBUTE']);
    // Ordinary spreads keep working: a safe literal and a component-forwarded object.
    expect(codes(`const props = { title: 'safe' };
export const A = () => <main {...props} {...testIdProps("a.root")}>x</main>;`)).toEqual([]);
    expect(codes(`export const A = (p: object) => <main {...p} {...testIdProps("a.root")}>x</main>;`)).toEqual([]);
  });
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
    expect(codes(`const p = testIdProps;\nexport const A = () => <div {...p('a.b')}>x</div>;`)).toEqual(['MACRO_ALIAS']);
    expect(codes(`export function A(testIdProps: unknown) { return <div {...testIdProps('a.b')}>x</div>; }`)).toContain('MACRO_SHADOWED');
    expect(codes(`const p = testIdProps('a.b');\nexport const A = () => <div {...p}>x</div>;`)).toEqual(['MACRO_CALL_POSITION']);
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

  test('spread keys the analysis cannot read stay legal (the artifact scan is their net)', () => {
    expect(codes(`export const A = (attrs: object) => <main {...{ title: 'safe', ...attrs }} {...testIdProps("a.root")}>x</main>;`)).toEqual([]);
    expect(codes(`let props = { 'data-testid': 'old' };\nexport const A = () => <main {...props} {...testIdProps("a.root")}>x</main>;`)).toEqual([]);
    expect(codes(`export const A = ({ props }: { props: object }) => <main {...props} {...testIdProps("a.root")}>x</main>;`)).toEqual([]);
  });
});
