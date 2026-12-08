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
import { analyzeStamps, dedupeStamps, findSpreadMutation, validateStamps, type StampRecord } from '../lib/cli/stamps';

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

/**
 * The strict lane's writer check over one module, shaped like a verdict.
 *
 * `findSpreadMutation` is what the build runs to refuse a write into a spread
 * object (`RETAINED_ATTRIBUTE`) while the E2E lane keeps the attribute. Macro
 * mode no longer reasons about writes at all - it accepts three proven forms and
 * refuses everything else - so the shapes below are pinned against the function
 * that still implements the reasoning, not against the macro verdict.
 */
const strictAnalyze = (code: string): { diagnostics: { code: string; message: string }[] } => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-mutation-'));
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
    const sourceFile = program.getSourceFile(file)!;
    const checker = program.getTypeChecker();
    let declaration: import('typescript').Node | undefined;
    const visit = (node: import('typescript').Node): void => {
      if (declaration === undefined && ts.isJsxSpreadAttribute(node)) {
        const expression = ts.isParenthesizedExpression(node.expression) ? node.expression.expression : node.expression;
        if (ts.isIdentifier(expression) && expression.text !== 'testIdProps') {
          declaration = checker.getSymbolAtLocation(expression)?.valueDeclaration;
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
    if (declaration === undefined) return { diagnostics: [] };
    const mutation = findSpreadMutation(ts, checker, sourceFile, declaration, 'data-testid', { calls: true });
    if (!mutation) return { diagnostics: [] };
    return {
      diagnostics: [
        mutation.kind === 'raw'
          ? { code: 'RAW_ATTRIBUTE', message: 'a spread on this element statically carries the test ID attribute' }
          : { code: 'UNSAFE_SPREAD', message: 'writes into an object this spread reads after its declaration' },
      ],
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const strictCodes = (code: string): string[] => strictAnalyze(code).diagnostics.map((diagnostic) => diagnostic.code);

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
    expect(analyze(alias).diagnostics[0].message).toMatch(/is not proven here/);
    // A statically named ordinary key write is a use of the binding, not a
    // spread: the object moves to the explicit path, where the helper is the
    // documented form and keeps the write itself untouched.
    expect(codes(`const props = { title: 'safe' };
props.title = 'changed';
export const A = () => <main {...props} {...testIdProps("a.root")}>x</main>;`)).toEqual(['UNSAFE_SPREAD']);
    expect(codes(`import { omitTestIdAttribute } from '@playwright-elements/testids/strippable';
const props = { title: 'safe' };
props.title = 'changed';
export const A = () => <main {...omitTestIdAttribute(props)} {...testIdProps("a.root")}>x</main>;`)).toEqual([]);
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

/**
 * Round-8 reproductions. Each one is the exact shape that shipped a test
 * attribute into a production DOM in the release candidate, kept in-process
 * here so the analyzer's verdict (and its code) is pinned without a build.
 */
test.describe('the spread is judged when it runs, not when the literal was written', () => {
  const spread = (body: string): string => `${body}
export const A = () => <main {...props} {...testIdProps("watchlist.root")}>Hello</main>;`;

  test('a mutator whose key the analysis cannot read is a write, not a miss', () => {
    const reflect = spread(`const attr = ["data", "testid"].join(document.documentElement.dataset.separator ?? "-");
const props: Record<string, string> = { title: "safe" };
Reflect.set(props, attr, "reflect-marker");`);
    expect(strictCodes(reflect)).toEqual(['UNSAFE_SPREAD']);
    expect(strictAnalyze(reflect).diagnostics[0].message).toMatch(/writes into an object/);
    // The same mutator with a readable, ordinary key stays legal.
    expect(strictCodes(spread(`const props: Record<string, string> = { title: "safe" };
Reflect.set(props, "title", "updated");`))).toEqual([]);
    // `delete`/`defineProperty` with an unreadable key are the same write.
    expect(strictCodes(spread(`const attr = ["data", "testid"].join("-");
const props: Record<string, string> = { title: "safe" };
Object.defineProperty(props, attr, { enumerable: true, value: "defined" });`))).toEqual(['UNSAFE_SPREAD']);
  });

  test('a call that receives the object is a write into it, at any binding depth', () => {
    const decorate = spread(`const attr = ["data", "testid"].join(document.documentElement.dataset.separator ?? "-");
const props: Record<string, string> = { title: "safe" };
function decorate(obj: Record<string, string>, name: string) { obj[name] = "through-call"; }
decorate(props, attr);`);
    expect(strictCodes(decorate)).toEqual(['UNSAFE_SPREAD']);
    expect(strictAnalyze(decorate).diagnostics[0].message).toMatch(/writes into an object/);
    // A method call on the object can mutate its own receiver too.
    expect(strictCodes(spread(`const props: Record<string, string> = { title: "safe" };
props.assign("data-testid", "method-marker");`))).toEqual(['UNSAFE_SPREAD']);
    // Reading is not writing: a helper that only reads keeps the spread provable.
    expect(strictCodes(spread(`const props: Record<string, string> = { title: "safe" };
function read(obj: Record<string, string>): string { return obj.title ?? ""; }
read(props);`))).toEqual([]);
    // The callee's own writes are followed one call deep, with the argument
    // mapping: a safe key inside a safe key stays provable…
    expect(strictCodes(spread(`const props: Record<string, string> = { title: "safe" };
function inner(target: Record<string, string>) { target.title = "x"; }
function decorate(first: Record<string, string>) { inner(first); }
decorate(props);`))).toEqual([]);
    // …while an unreadable key carried through the same chain is a write.
    expect(strictCodes(spread(`const attr = ["data", "testid"].join("-");
const props: Record<string, string> = { title: "safe" };
function inner(target: Record<string, string>, name: string) { target[name] = "x"; }
function decorate(first: Record<string, string>, name: string) { inner(first, name); }
decorate(props, attr);`))).toEqual(['UNSAFE_SPREAD']);
    // A rest parameter maps a static element index onto the ARGUMENT: `items[1]`
    // writes the second argument, so the first spread stays provable…
    expect(strictCodes(spread(`const props: Record<string, string> = { title: "safe" };
const other: Record<string, string> = { title: "other" };
const key = ["data", "testid"].join("-");
function decorate(...items: Record<string, string>[]) { items[1][key] = "x"; }
decorate(props, other);`))).toEqual([]);
    // …and writing the first one is refused.
    expect(strictCodes(spread(`const props: Record<string, string> = { title: "safe" };
const other: Record<string, string> = { title: "other" };
const key = ["data", "testid"].join("-");
function decorate(...items: Record<string, string>[]) { items[0][key] = "x"; }
decorate(props, other);`))).toEqual(['UNSAFE_SPREAD']);
    // A runtime element index can hit any argument from the rest position on.
    expect(strictCodes(spread(`const props: Record<string, string> = { title: "safe" };
const key = ["data", "testid"].join("-");
function decorate(...items: Record<string, string>[]) { items[key.length][key] = "x"; }
decorate(props);`))).toEqual(['UNSAFE_SPREAD']);
    // Handing the object OUT of the callee is a handoff, not a read: through a
    // return, an alias the body creates, a member store, or `arguments`.
    expect(strictCodes(spread(`const props: Record<string, string> = { title: "safe" };
function identity(o: Record<string, string>) { return o; }
identity(props);`))).toEqual(['UNSAFE_SPREAD']);
    expect(strictCodes(spread(`const props: Record<string, string> = { title: "safe" };
const key = ["data", "testid"].join("-");
function alias(o: Record<string, string>) { const a = o; a[key] = "x"; }
alias(props);`))).toEqual(['UNSAFE_SPREAD']);
    expect(strictCodes(spread(`const props: Record<string, string> = { title: "safe" };
function store(o: Record<string, string>) { (globalThis as unknown as { held: object }).held = o; }
store(props);`))).toEqual(['UNSAFE_SPREAD']);
    expect(strictCodes(spread(`const props: Record<string, string> = { title: "safe" };
function sneaky() { return arguments.length; }
sneaky(props);`))).toEqual(['UNSAFE_SPREAD']);
  });

  test('a key is what it holds at the write, not what its initializer said', () => {
    const reassigned = spread(`const attr = ["data", "testid"].join(document.documentElement.dataset.separator ?? "-");
const props: Record<string, string> = { title: "safe" };
let name = "title";
name = attr;
props[name] = "changed-key";`);
    expect(strictCodes(reassigned)).toEqual(['UNSAFE_SPREAD']);
    // A `const` key is one value, so the static read still holds.
    expect(strictCodes(spread(`const props: Record<string, string> = { title: "safe" };
const name = "title";
props[name] = "updated";`))).toEqual([]);
  });

  test('the positive control stays green', () => {
    expect(strictCodes(spread(`const props: Record<string, string> = { title: "safe" };
props.title = "updated";`))).toEqual([]);
  });
});

test.describe('the spread is proven by three forms, everything else is an explicit path', () => {
  const element = '<main {...props} {...testIdProps("a.root")}>x</main>';
  const spread = (body: string, mark = element): string => `${body}\nexport const A = () => ${mark};`;
  const helper = (body: string): string =>
    `import { omitTestIdAttribute } from '@playwright-elements/testids/strippable';\n${body}\nexport const A = () => <main {...omitTestIdAttribute(props)} {...testIdProps("a.root")}>x</main>;`;

  test('an inline literal, a spread-only const and the helper are accepted', () => {
    expect(codes(spread('const props = { title: "safe" };'))).toEqual([]);
    expect(codes('export const A = () => <main {...{ title: "inline" }} {...testIdProps("a.root")}>x</main>;')).toEqual([]);
    // A nested spread inside the literal is judged by the same rule.
    expect(codes('const base = { title: "inline" };\nexport const A = () => <main {...{ ...base, id: "x" }} {...testIdProps("a.root")}>x</main>;')).toEqual([]);
    // A primitive member READ is data: it cannot be written back.
    expect(codes(spread('const props = { title: "safe" };', '<main {...props} {...testIdProps("a.root")}>{props.title}</main>'))).toEqual([]);
    expect(
      codes(`import { omitTestIdAttribute } from '@playwright-elements/testids/strippable';
const props = { title: "safe" };
props.title = "updated";
export const A = () => <main {...omitTestIdAttribute(props)} {...testIdProps("a.root")}>x</main>;`),
    ).toEqual([]);
  });

  test('every route that leaves the spread is refused with both migrations', () => {
    // The object reaches a call: the callee writes a key this module cannot see.
    const routes: [string, string][] = [
      ['a call argument', 'const props = { title: "safe" };\nfunction decorate(target: Record<string, string>) { target.title = "x"; }\ndecorate(props);'],
      ['an alias', 'const props = { title: "safe" };\nconst alias = props;\nalias.title = "x";'],
      ['a member write', 'const props = { title: "safe" };\nprops.title = "changed";'],
      ['a container', 'const props = { title: "safe" };\nconst holder = { props };\nholder.props.title = "x";'],
      ['an export', 'const props = { title: "safe" };\nexport { props };'],
      ['an object-valued member read', 'const props = { attrs: {} as Record<string, string>, title: "safe" };\nprops.attrs.title = "x";'],
    ];
    for (const [label, body] of routes) {
      const refused = analyze(spread(body));
      expect(refused.diagnostics.map((diagnostic) => diagnostic.code), label).toEqual(['UNSAFE_SPREAD']);
      expect(refused.diagnostics[0].message, label).toContain('omitTestIdAttribute(props)');
      expect(refused.diagnostics[0].message, label).toContain('{...{ id: props.id }}');
      expect(refused.diagnostics[0].location, label).toMatch(/App\.tsx:\d+:\d+/);
      // The same route through the helper is the documented migration.
      expect(codes(`import { omitTestIdAttribute } from '@playwright-elements/testids/strippable';\n${body}\nexport const A = () => <main {...omitTestIdAttribute(props)} {...testIdProps("a.root")}>x</main>;`), label).toEqual([]);
    }
    // A parameter and a `let` are never one value.
    expect(codes('export const A = ({ props }: { props: Record<string, string> }) => <main {...props} {...testIdProps("a.root")}>x</main>;')).toEqual(['UNSAFE_SPREAD']);
    expect(codes('let props = { title: "safe" };\nexport const A = () => <main {...props} {...testIdProps("a.root")}>x</main>;')).toEqual(['UNSAFE_SPREAD']);
  });

  test('a component still forwards an opaque spread', () => {
    expect(codes('const Card = (p: { title: string }) => <section>{p.title}</section>;\nexport const A = ({ props }: { props: { title: string } }) => <main><Card {...props} /></main>;')).toEqual([]);
  });
});

test.describe('without a checker a name must mean one thing', () => {
  /** The plugin parses a module outside every tsconfig with setParentNodes. */
  const analyzeParsed = (code: string): ReturnType<typeof analyzeStamps> => {
    const file = '/virtual/App.tsx';
    const sourceFile = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    return analyzeStamps(ts, sourceFile, undefined, file, 'data-testid');
  };
  const parsedCodes = (code: string): string[] => analyzeParsed(code).diagnostics.map((diagnostic) => diagnostic.code);

  test('a const shadowed by a same-name parameter is opaque, not read through the const', () => {
    const shadowed = `const props = { title: "ordinary" };
function View(props: Record<string, string>) {
  return <aside {...props}>Outside</aside>;
}
const attr = ["data", "testid"].join(document.documentElement.dataset.separator ?? "-");
export const element = <View {...Object.fromEntries([[attr, "foreign-shadow"]])} />;
`;
    // Without a checker the single-name read judged `<aside {...props}>` by the
    // module-level literal while the spread really read the parameter.
    expect(parsedCodes(shadowed)).toEqual(['UNSAFE_SPREAD']);
    // Two bindings share the name, so without a checker nothing is read: the
    // message says so instead of naming a literal the spread never reads.
    expect(analyzeParsed(shadowed).diagnostics[0].message).toMatch(/outside every tsconfig the build analyzed/);
  });

  test('the same module through a real checker reaches the same verdict', () => {
    expect(codes(`const props = { title: "ordinary" };
function View(props: Record<string, string>) {
  return <aside {...props}>Outside</aside>;
}
export const element = <View {...Object.fromEntries([["data-testid", "foreign-shadow"]])} />;
`)).toEqual(['UNSAFE_SPREAD']);
  });

  test('a name declared once is still read, and a computed key is still refused', () => {
    // A write through the binding moves the object to the explicit path even
    // without a checker; the helper is the form that works there.
    expect(parsedCodes(`const props: Record<string, string> = { title: "safe" };
props.title = "updated";
export const A = () => <main {...props} {...testIdProps("watchlist.root")}>x</main>;`)).toEqual(['UNSAFE_SPREAD']);
    // The helper is resolved by symbol, so it needs a checker: outside every
    // tsconfig the call is opaque and the module must be analyzed through one.
    expect(parsedCodes(`import { omitTestIdAttribute } from '@playwright-elements/testids/strippable';
const props: Record<string, string> = { title: "safe" };
props.title = "updated";
export const A = () => <main {...omitTestIdAttribute(props)} {...testIdProps("watchlist.root")}>x</main>;`)).toEqual(['UNSAFE_SPREAD']);
    expect(codes(`import { omitTestIdAttribute } from '@playwright-elements/testids/strippable';
const props: Record<string, string> = { title: "safe" };
props.title = "updated";
export const A = () => <main {...omitTestIdAttribute(props)} {...testIdProps("watchlist.root")}>x</main>;`)).toEqual([]);
    // Control kept from the previous review: the simple computed-key probe
    // outside a tsconfig is refused.
    expect(parsedCodes(`const attr = ["data", "testid"].join(document.documentElement.dataset.separator ?? "-");
const props: Record<string, string> = { title: "safe" };
const spread = { ...props, [attr]: "computed" };
export const A = () => <main {...spread}>x</main>;`)).toEqual(['RAW_ATTRIBUTE']);
  });
});

test.describe('the forwarding helper form is matched against what the adapter rewrites', () => {
  const helper = (call: string): string => `import { omitTestIdAttribute } from '@playwright-elements/testids/strippable';
const attr = ["data", "testid"].join(document.documentElement.dataset.separator ?? "-");
const props: Record<string, unknown> = { [attr]: "optional-marker" };
export const A = () => <main {...${call}}>x</main>;`;

  test('an optional call is refused: the adapter never pins its strip decision', () => {
    const optional = helper('omitTestIdAttribute?.(props)');
    expect(codes(optional)).toEqual(['UNSAFE_SPREAD']);
    expect(analyze(optional).diagnostics[0].message).toMatch(/optional call/);
  });

  test('the plain one-argument call stays the verified form', () => {
    expect(codes(helper('omitTestIdAttribute(props)'))).toEqual([]);
    expect(codes(helper('omitTestIdAttribute(props, undefined, false)'))).toEqual(['UNSAFE_SPREAD']);
  });
});

test.describe('the callee a call denotes decides the write', () => {
  /** Analyzes App.tsx in a program that also holds sibling `files`. */
  const analyzeWith = (code: string, files: Record<string, string>): ReturnType<typeof analyzeStamps> => {
    const dir = mkdtempSync(join(tmpdir(), 'pe-analyzer-callee-'));
    try {
      const app = join(dir, 'App.tsx');
      writeFileSync(app, code);
      const roots = [app];
      for (const [name, text] of Object.entries(files)) {
        const file = join(dir, name);
        writeFileSync(file, text);
        roots.push(file);
      }
      const program = ts.createProgram(roots, {
        jsx: ts.JsxEmit.ReactJSX,
        strict: true,
        skipLibCheck: true,
        noEmit: true,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
      });
      return analyzeStamps(ts, program.getSourceFile(app)!, program.getTypeChecker(), app, 'data-testid');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const withFiles = (code: string, files: Record<string, string>): string[] =>
    analyzeWith(code, files).diagnostics.map((diagnostic) => diagnostic.code);

  test('a helper reached through a barrel is the same function, with the same writes', () => {
    const app = `import { decorate } from './barrel';
const attr = ['data', 'testid'].join(document.documentElement.dataset.separator ?? '-');
const props: Record<string, string> = { title: 'safe' };
decorate(props, attr);
export const A = () => <main {...props} {...testIdProps("watchlist.root")}>Hello</main>;
`;
    const files = {
      'barrel.ts': `export { decorate } from './impl';\n`,
      'impl.ts': `export function decorate(target: Record<string, string>, name: string) { target[name] = 'x'; }\n`,
    };
    expect(withFiles(app, files)).toEqual(['UNSAFE_SPREAD']);
    // The same barrel over a read-only helper still moves the object to the
    // explicit path - a call receives it either way - and the helper form is
    // what macro mode accepts there.
    const readOnly = app.replace("decorate(props, attr);", "read(props);").replace("import { decorate } from './barrel';", "import { read } from './barrel';");
    expect(
      withFiles(readOnly, {
        'barrel.ts': `export { read } from './impl';\n`,
        'impl.ts': `export function read(target: Record<string, string>) { return target.title ?? ''; }\n`,
      }),
    ).toEqual(['UNSAFE_SPREAD']);
    const forwarded = app
      .replace("decorate(props, attr);", "read(props);")
      .replace("import { decorate } from './barrel';", "import { read } from './barrel';\nimport { omitTestIdAttribute } from '@playwright-elements/testids/strippable';")
      .replace('{...props}', '{...omitTestIdAttribute(props)}');
    expect(
      withFiles(forwarded, {
        'barrel.ts': `export { read } from './impl';\n`,
        'impl.ts': `export function read(target: Record<string, string>) { return target.title ?? ''; }\n`,
      }),
    ).toEqual([]);
  });

  test('an arrow const, a method and an unresolvable target are read as calls', () => {
    const wrap = (body: string): string => `${body}
export const A = () => <main {...props} {...testIdProps("watchlist.root")}>Hello</main>;`;
    // An arrow const is a function this program declares.
    expect(codes(wrap(`const attr = ['data', 'testid'].join('-');
const props: Record<string, string> = { title: 'safe' };
const decorate = (obj: Record<string, string>, name: string) => { obj[name] = 'x'; };
decorate(props, attr);`))).toEqual(['UNSAFE_SPREAD']);
    // A builtin method is a declaration with no body to read: a handoff.
    expect(codes(wrap(`const props: Record<string, string> = { title: 'safe' };
Object.keys(props);`))).toEqual(['UNSAFE_SPREAD']);
    // A method call on the OBJECT can write its own receiver: the callee has no
    // readable body either, so it stays unproven.
    expect(codes(wrap(`const props: Record<string, string> = { title: 'safe' };
props.assign('data-testid', 'method-marker');`))).toEqual(['UNSAFE_SPREAD']);
  });

  test('delete, in the owner and inside the callee, is a write', () => {
    const wrap = (body: string): string => `${body}
export const A = () => <main {...props} {...testIdProps("watchlist.root")}>Hello</main>;`;
    expect(codes(wrap(`const key = ['data', 'testid'].join('-');
const props: Record<string, string> = { title: 'safe' };
delete props[key];`))).toEqual(['UNSAFE_SPREAD']);
    expect(codes(wrap(`const key = ['data', 'testid'].join('-');
const props: Record<string, string> = { title: 'safe' };
function drop(o: Record<string, string>) { delete o[key]; }
drop(props);`))).toEqual(['UNSAFE_SPREAD']);
    // Deleting a spelled, ordinary key cannot introduce the attribute, but it is
    // still a write through the binding: the explicit helper form covers it.
    expect(codes(wrap(`const props: Record<string, string> = { title: 'safe' };
delete props.title;`))).toEqual(['UNSAFE_SPREAD']);
    expect(codes(`import { omitTestIdAttribute } from '@playwright-elements/testids/strippable';
const props: Record<string, string> = { title: 'safe' };
delete props.title;
export const A = () => <main {...omitTestIdAttribute(props)} {...testIdProps("watchlist.root")}>Hello</main>;`)).toEqual([]);
  });

  test('a method on a parameter inside the callee is a write into that argument', () => {
    const wrap = (body: string): string => `${body}
export const A = () => <main {...props} {...testIdProps("watchlist.root")}>Hello</main>;`;
    expect(codes(wrap(`const props: Record<string, string> = { title: 'safe' };
function touch(o: Record<string, string>) { o.hydrate('data-testid'); }
touch(props);`))).toEqual(['UNSAFE_SPREAD']);
  });
});

/**
 * Round-9 reproductions. The same object can reach a callee at ANY position, in
 * a tuple spread, inside a container, or as a method receiver writing through
 * `this`; each of those shipped the attribute into a production DOM. The last
 * case is the opposite defect: a write to a DIFFERENT object that happens to
 * share the name refused a provable spread.
 */
test.describe('every route the object takes into a call is judged', () => {
  /** The attribute composed at render time: no static key at all. */
  const RUNTIME_KEY = `["data", "testid"].join(document.documentElement.dataset.separator ?? "-")`;
  const spread = (body: string): string =>
    `${body}\nexport const A = () => <main {...props} {...testIdProps("watchlist.root")}>Hello</main>;`;

  test('the same object in a second argument position is the same write', () => {
    const second = spread(`const key = ${RUNTIME_KEY};
const props: Record<string, string> = { title: "reused-argument" };
function decorate(first: Record<string, string>, second: Record<string, string>, name: string) {
  second[name] = first.title;
}
decorate(props, props, key);`);
    expect(strictCodes(second)).toEqual(['UNSAFE_SPREAD']);
    expect(strictAnalyze(second).diagnostics[0].message).toMatch(/writes into an object/);
    // Reading the object twice is still not writing it.
    expect(strictCodes(spread(`const props: Record<string, string> = { title: "safe" };
function peek(first: Record<string, string>, second: Record<string, string>) { return (first.title ?? "") + (second.title ?? ""); }
peek(props, props);`))).toEqual([]);
  });

  test('a tuple spread argument keeps the positions it carries', () => {
    expect(strictCodes(spread(`const key = ${RUNTIME_KEY};
const props: Record<string, string> = { title: "safe" };
function decorate(obj: Record<string, string>, name: string) { obj[name] = "spread-argument"; }
const args = [props, key] as const;
decorate(...args);`))).toEqual(['UNSAFE_SPREAD']);
    // A hole before the object moves it to an index the analysis cannot name,
    // and a callee that writes through its rest array can hit it.
    expect(strictCodes(spread(`const key = ${RUNTIME_KEY};
const props: Record<string, string> = { title: "safe" };
function decorate(...items: unknown[]) { (items[items.length - 1] as Record<string, string>)[key] = "spread-argument"; }
const tail: unknown[] = [];
decorate(...tail, props, key);`))).toEqual(['UNSAFE_SPREAD']);
    // The same tuple into a callee that only reads stays provable.
    expect(strictCodes(spread(`const props: Record<string, string> = { title: "safe" };
function read(obj: Record<string, string>, extra: string) { return (obj.title ?? "") + extra; }
const args = [props, "x"] as const;
read(...args);`))).toEqual([]);
  });

  test('a container that stores the object is not the object', () => {
    expect(strictCodes(spread(`const key = ${RUNTIME_KEY};
const props: Record<string, string> = { title: "safe" };
const holder = { props };
holder.props[key] = "member-alias";`))).toEqual(['UNSAFE_SPREAD']);
    // Reaching the object through the container under a key it spells is safe.
    expect(strictCodes(spread(`const props: Record<string, string> = { title: "safe" };
const holder = { props };
holder.props.title = "updated";`))).toEqual([]);
    // Replacing another member of the container mutates nothing the element spreads.
    expect(strictCodes(spread(`const props: Record<string, string> = { title: "safe" };
const holder = { props, other: 1 };
holder.other = 2;`))).toEqual([]);
    // The container's member is the object, so a call through it is judged too.
    expect(strictCodes(spread(`const props: Record<string, string> = { title: "safe" };
const key = ${RUNTIME_KEY};
function decorate(first: Record<string, string>, name: string) { first[name] = "x"; }
const holder = { props };
decorate(holder.props, key);`))).toEqual(['UNSAFE_SPREAD']);
  });

  test('a method can write its own receiver through this', () => {
    expect(strictCodes(spread(`const key = ${RUNTIME_KEY};
const props = { title: "safe", update() { Reflect.set(this, key, "method-receiver"); } };
props.update();`))).toEqual(['UNSAFE_SPREAD']);
    // `this` under a statically named ordinary key cannot introduce the attribute.
    expect(strictCodes(spread(`const props = { title: "safe", update() { this.title = "updated"; } };
props.update();`))).toEqual([]);
    // Handing the receiver out of the method is a handoff, not a read.
    expect(strictCodes(spread(`const props = { title: "safe", leak() { return this; } };
props.leak();`))).toEqual(['UNSAFE_SPREAD']);
  });

  test('a write is matched by binding, not by name', () => {
    // The write happens to a DIFFERENT `props` in another function: the spread
    // object never sees it, so the build must stay green.
    const sameName = `const props = { title: "safe" };
function label() {
  const props: Record<string, string> = {};
  props[${RUNTIME_KEY}] = "local-only";
  return props.title ?? "text";
}
export const A = () => <main {...props} {...testIdProps("watchlist.root")}>{label()}</main>;`;
    expect(strictCodes(sameName)).toEqual([]);
    // The SAME binding is still judged: the identity is the binding, not the text.
    expect(strictCodes(spread(`const props: Record<string, string> = { title: "safe" };
props[${RUNTIME_KEY}] = "same-binding";`))).toEqual(['UNSAFE_SPREAD']);
  });
});

/**
 * Round-10 reproductions. The position model still lost the object in four
 * ways, and each of them shipped its attribute into a production DOM: a tuple
 * spread numbered from zero (so a preceding argument shifted every position),
 * a container stored INSIDE a container, an alias bound by assignment instead
 * of a declarator, and an optional call the call walk skipped outright.
 */
test.describe('the position model follows every route the object can take', () => {
  const RUNTIME_KEY = `["data", "testid"].join(document.documentElement.dataset.separator ?? "-")`;
  const spread = (body: string): string =>
    `${body}\nexport const A = () => <main {...props} {...testIdProps("watchlist.root")}>Hello</main>;`;

  test('an argument before a tuple spread shifts the positions it carries', () => {
    expect(strictCodes(spread(`const key = ${RUNTIME_KEY};
function decorate(_flag: boolean, obj: Record<string, string>, name: string) { obj[name] = "prefixed-tuple"; }
const props: Record<string, string> = { title: "safe" };
const args = [props, key] as const;
decorate(false, ...args);`))).toEqual(['UNSAFE_SPREAD']);
    // The same shift into a callee that only reads the object stays provable:
    // the position is judged, and position 1 is read, not written.
    expect(strictCodes(spread(`function read(_flag: boolean, obj: Record<string, string>, extra: string) { return (obj.title ?? "") + extra; }
const props: Record<string, string> = { title: "safe" };
const args = [props, "x"] as const;
read(true, ...args);`))).toEqual([]);
    // Two prefixes: the object lands at position 2, which the callee writes.
    expect(strictCodes(spread(`const key = ${RUNTIME_KEY};
function decorate(_a: boolean, _b: boolean, obj: Record<string, string>, name: string) { obj[name] = "x"; }
const props: Record<string, string> = { title: "safe" };
const args = [props, key] as const;
decorate(false, true, ...args);`))).toEqual(['UNSAFE_SPREAD']);
  });

  test('a container of a container holds the object, not a copy of it', () => {
    expect(strictCodes(spread(`const key = ${RUNTIME_KEY};
const props: Record<string, string> = { title: "safe" };
const holder = { inner: { props } };
holder.inner.props[key] = "nested-container";`))).toEqual(['UNSAFE_SPREAD']);
    // Replacing the inner container with a fresh one that stores the object is
    // the same route, and the write through it is the same write.
    expect(strictCodes(spread(`const key = ${RUNTIME_KEY};
const props: Record<string, string> = { title: "safe" };
const holder: { inner: { props?: Record<string, string> } } = { inner: {} };
holder.inner = { props };
holder.inner.props![key] = "assigned-container";`))).toEqual(['UNSAFE_SPREAD']);
    // An ordinary key written through the nested container is still ordinary.
    expect(strictCodes(spread(`const props: Record<string, string> = { title: "safe" };
const holder = { inner: { props } };
holder.inner.props.title = "updated";`))).toEqual([]);
  });

  test('an alias bound by assignment is the same object', () => {
    expect(strictCodes(spread(`const key = ${RUNTIME_KEY};
const props: Record<string, string> = { title: "safe" };
let alias: typeof props;
alias = props;
alias[key] = "assigned-alias";`))).toEqual(['UNSAFE_SPREAD']);
    // An alias that is initialized in its declarator keeps working, and a
    // statically named ordinary key stays provable through either form.
    expect(strictCodes(spread(`const props: Record<string, string> = { title: "safe" };
const first = props;
let second: typeof props;
second = first;
second.title = "updated";`))).toEqual([]);
  });

  test('an optional call reaches the same callee', () => {
    expect(strictCodes(spread(`const key = ${RUNTIME_KEY};
const props: Record<string, string> = { title: "safe" };
function decorate(obj: Record<string, string>, name: string) { obj[name] = "optional-mutation"; }
decorate?.(props, key);`))).toEqual(['UNSAFE_SPREAD']);
    // An optional method on the object is the same receiver.
    expect(strictCodes(spread(`const key = ${RUNTIME_KEY};
const props: Record<string, string> = { title: "safe", decorate(name: string) { Reflect.set(this, name, "x"); } };
props.decorate?.(key);`))).toEqual(['UNSAFE_SPREAD']);
    // Optional or not, a helper that only reads keeps the spread provable.
    expect(strictCodes(spread(`const props: Record<string, string> = { title: "safe" };
function read(obj: Record<string, string>): string { return obj.title ?? ""; }
read?.(props);`))).toEqual([]);
  });
});

/**
 * Round-10 shapes of the reach model itself: the container cases a tuple spread
 * never exercises. Each one is a route the object takes into a write, so each
 * one has to be refused - and the shapes that cannot name a key stay refused
 * instead of silently dropping out of the model.
 */
test.describe('the reach model follows the container shapes it can read', () => {
  const RUNTIME_KEY = `["data", "testid"].join(document.documentElement.dataset.separator ?? "-")`;
  const spread = (body: string): string =>
    `${body}\nexport const A = () => <main {...props} {...testIdProps("watchlist.root")}>Hello</main>;`;

  test('a container spread carries the reference on', () => {
    // `{ ...holder }` copies the member that STORES the object: the copy is a
    // container too, and writing through it writes the spread object.
    expect(strictCodes(spread(`const key = ${RUNTIME_KEY};
const props: Record<string, string> = { title: "safe" };
const holder = { props };
const copy = { ...holder };
copy.props[key] = "container-spread";`))).toEqual(['UNSAFE_SPREAD']);
    // A spread of something that is not a container copies values, not the
    // object: the spread stays provable.
    expect(strictCodes(spread(`const props: Record<string, string> = { title: "safe" };
const plain = { title: "other" };
const copy = { ...plain };
copy.title = "updated";`))).toEqual([]);
  });

  test('an array with a spread is a container of unknowable shape', () => {
    expect(strictCodes(spread(`const key = ${RUNTIME_KEY};
const props: Record<string, string> = { title: "safe" };
const tail = [props];
const tuple = [1, ...tail];
tuple[1][key] = "array-spread";`))).toEqual(['UNSAFE_SPREAD']);
  });

  test('a conditional reaches the object from either branch', () => {
    expect(strictCodes(spread(`const key = ${RUNTIME_KEY};
const props: Record<string, string> = { title: "safe" };
const other: Record<string, string> = { title: "other" };
const pick = key.length > 0 ? props : other;
pick[key] = "conditional";`))).toEqual(['UNSAFE_SPREAD']);
    // The same conditional over a CONTAINER keeps the member route.
    expect(strictCodes(spread(`const key = ${RUNTIME_KEY};
const props: Record<string, string> = { title: "safe" };
const holder = { props };
const other = { props: { title: "other" } };
const pick = key.length > 0 ? holder : other;
pick.props[key] = "conditional-container";`))).toEqual(['UNSAFE_SPREAD']);
  });

  test('a destructured parameter cannot be followed, so the call is a write', () => {
    // The callee writes `obj[key]` through a DESTRUCTURED parameter: there is no
    // parameter symbol to map the write back to an argument position, so the
    // position is unprovable instead of silently safe.
    expect(strictCodes(spread(`const key = ${RUNTIME_KEY};
const props: Record<string, string> = { title: "safe" };
function decorate({ obj }: { obj: Record<string, string> }, name: string) { obj[name] = "destructured"; }
decorate({ obj: props }, key);`))).toEqual(['UNSAFE_SPREAD']);
    // A destructured parameter means the callee gets a CONTAINER, and a
    // container position proves nothing about the member - even for a body that
    // only reads it. Pass the object itself to keep the spread provable.
    expect(strictCodes(spread(`const props: Record<string, string> = { title: "safe" };
function read({ obj }: { obj: Record<string, string> }) { return obj.title ?? ""; }
read({ obj: props });`))).toEqual(['UNSAFE_SPREAD']);
    expect(strictCodes(spread(`const props: Record<string, string> = { title: "safe" };
function read(obj: Record<string, string>) { return obj.title ?? ""; }
read(props);`))).toEqual([]);
  });

  test('a container reached through an assigned alias is the same container', () => {
    expect(strictCodes(spread(`const key = ${RUNTIME_KEY};
const props: Record<string, string> = { title: "safe" };
const holder = { props };
let aliased: typeof holder;
aliased = holder;
aliased.props[key] = "container-alias";`))).toEqual(['UNSAFE_SPREAD']);
    // Reassigning the alias to a container of a DIFFERENT object proves nothing
    // about the spread, so the ordinary write stays legal.
    expect(strictCodes(spread(`const props: Record<string, string> = { title: "safe" };
const holder = { props };
let aliased: { props: Record<string, string> };
aliased = { props: { title: "other" } };
aliased.props.title = "updated";`))).toEqual([]);
  });

  test('a container receiver proves nothing about the member it stores', () => {
    // `holder.update()` gives the callee the CONTAINER, and a container member
    // is exactly what cannot be followed: the receiver position is unprovable.
    expect(strictCodes(spread(`const key = ${RUNTIME_KEY};
const props: Record<string, string> = { title: "safe" };
const holder = { props, update() { return this.props.title ?? ""; } };
holder.update();`))).toEqual(['UNSAFE_SPREAD']);
    // The object itself as the receiver keeps its own summary: a method that
    // reads the object cannot add the attribute.
    expect(strictCodes(spread(`const props = { title: "safe", read() { return this.title; } };
props.read();`))).toEqual([]);
  });

  test('a nested spread inside a tuple moves the rest of its positions', () => {
    expect(strictCodes(spread(`const key = ${RUNTIME_KEY};
const props: Record<string, string> = { title: "safe" };
function decorate(...items: unknown[]) { void items; }
declare const rest: unknown[];
const args = [props, ...rest] as const;
decorate(...args);`))).toEqual(['UNSAFE_SPREAD']);
    // A hole BEFORE the object is the same: every position after it is
    // unknowable, and the object is after it.
    expect(strictCodes(spread(`const props: Record<string, string> = { title: "safe" };
function decorate(...items: unknown[]) { void items; }
declare const rest: unknown[];
const args = [...rest, props] as const;
decorate(...args);`))).toEqual(['UNSAFE_SPREAD']);
    // A tuple with no hole keeps every position known, so a read-only callee
    // still proves the spread.
    expect(strictCodes(spread(`const props: Record<string, string> = { title: "safe" };
function read(first: string, second: Record<string, string>) { return first + (second.title ?? ""); }
const args = ["x", props] as const;
read(...args);`))).toEqual([]);
  });

  test('an argument after a spread of unknowable length is unprovable', () => {
    expect(strictCodes(spread(`const key = ${RUNTIME_KEY};
const props: Record<string, string> = { title: "safe" };
function decorate(...items: unknown[]) { void items; }
declare const rest: unknown[];
decorate(...rest, props);`))).toEqual(['UNSAFE_SPREAD']);
    // A tuple before the object keeps its length, so the object's position is
    // still known and the callee's own summary decides.
    expect(strictCodes(spread(`const props: Record<string, string> = { title: "safe" };
function read(flag: boolean, extra: string, obj: Record<string, string>) { return (obj.title ?? "") + extra + flag; }
const head = [true, "x"] as const;
read(...head, props);`))).toEqual([]);
  });
});

/**
 * Round-11 reproductions. A container can refer to itself, and the reference
 * model used to chase that reference until the stack ran out - a plain
 * `holder.self = holder` failed `generate`, `check` and both builds with
 * `RangeError` instead of a verdict. The same model then lost the object on
 * three routes: the second branch of a conditional container, a member named at
 * runtime, and a write through a container that was ASSIGNED its member
 * (`holder.inner.props = props`).
 */
test.describe('the reference model survives a cycle and follows every branch', () => {
  const RUNTIME_KEY = `["data", "testid"].join(document.documentElement.dataset.separator ?? "-")`;
  const spread = (body: string): string =>
    `${body}\nexport const A = () => <main {...props} {...testIdProps("watchlist.root")}>Hello</main>;`;

  test('a container that stores itself is analyzed, not recursed to death', () => {
    // The positive fixture: the cycle never touches the spread object, so the
    // analysis has to finish and accept it.
    const safe = spread(`const props: Record<string, string> = { title: "safe" };
const holder: { props: Record<string, string>; self?: unknown } = { props };
holder.self = holder;
export const label = String(holder.props.title);`);
    expect(strictCodes(safe)).toEqual([]);
    // The cycle is a route to the object too: `holder.self.props` IS `props`.
    expect(strictCodes(spread(`const key = ${RUNTIME_KEY};
const props: Record<string, string> = { title: "safe" };
const holder: { props: Record<string, string>; self?: unknown; inner?: unknown } = { props };
holder.self = holder;
(holder.self as typeof holder).props[key] = "cyclic";`))).toEqual(['UNSAFE_SPREAD']);
    // Two containers that store each other terminate the same way.
    expect(strictCodes(spread(`const key = ${RUNTIME_KEY};
const props: Record<string, string> = { title: "safe" };
const left: Record<string, unknown> = { props };
const right: Record<string, unknown> = { peer: left };
left.peer = right;
(right.peer as typeof left).props = props;
((right.peer as typeof left).props as Record<string, string>)[key] = "mutual";`))).toEqual(['UNSAFE_SPREAD']);
  });

  test('a write through the member of an assigned nested container is refused', () => {
    expect(strictCodes(spread(`const key = ${RUNTIME_KEY};
const props: Record<string, string> = { title: "safe" };
const holder = { inner: { props: {} as Record<string, string> } };
holder.inner.props = props;
holder.inner.props[key] = "nested-write";`))).toEqual(['UNSAFE_SPREAD']);
    // An ordinary key written through the same path stays ordinary.
    expect(strictCodes(spread(`const props: Record<string, string> = { title: "safe" };
const holder = { inner: { props: {} as Record<string, string> } };
holder.inner.props = props;
holder.inner.props.title = "updated";`))).toEqual([]);
  });

  test('both branches of a conditional container are followed', () => {
    expect(strictCodes(spread(`const key = ${RUNTIME_KEY};
const props: Record<string, string> = { title: "safe" };
const left = document.documentElement.dataset.variant === "left";
const holder = left ? { first: props } : { second: props };
if (holder.second) holder.second[key] = "second-branch";`))).toEqual(['UNSAFE_SPREAD']);
    // …and the first branch is still the object.
    expect(strictCodes(spread(`const key = ${RUNTIME_KEY};
const props: Record<string, string> = { title: "safe" };
const left = document.documentElement.dataset.variant === "left";
const holder = left ? { first: props } : { second: props };
if (holder.first) holder.first[key] = "first-branch";`))).toEqual(['UNSAFE_SPREAD']);
    // A conditional over a DIFFERENT object proves nothing about the spread.
    expect(strictCodes(spread(`const key = ${RUNTIME_KEY};
const props: Record<string, string> = { title: "safe" };
const other: Record<string, string> = { title: "other" };
const left = document.documentElement.dataset.variant === "left";
const holder = left ? { first: other } : { second: other };
if (holder.second) holder.second[key] = "other-object";`))).toEqual([]);
    // `??` and `||` pick one of two values the same way.
    expect(strictCodes(spread(`const key = ${RUNTIME_KEY};
const props: Record<string, string> = { title: "safe" };
const maybe: { props: Record<string, string> } | undefined = undefined;
const holder = maybe ?? { props };
holder.props[key] = "nullish-branch";`))).toEqual(['UNSAFE_SPREAD']);
  });

  test('a container reassigned to another shape keeps every member it stored', () => {
    // The declaration's member map and the assignment's are MERGED: the second
    // member is what a write reaches, and dropping it lost the object.
    expect(strictCodes(spread(`const key = ${RUNTIME_KEY};
const props: Record<string, string> = { title: "safe" };
const other: Record<string, string> = { title: "other" };
let holder: { first: Record<string, string>; second?: Record<string, string> } = { first: props };
holder = { first: other, second: props };
holder.second![key] = "reassigned-container";`))).toEqual(['UNSAFE_SPREAD']);
    // A member stored under the same name in both shapes is the UNION of the
    // two reaches, so the nested one is still followed.
    expect(strictCodes(spread(`const key = ${RUNTIME_KEY};
const props: Record<string, string> = { title: "safe" };
let holder: { item: Record<string, unknown> } = { item: props };
holder = { item: { deep: props } };
(holder.item.deep as Record<string, string>)[key] = "unioned-container";`))).toEqual(['UNSAFE_SPREAD']);
    // An ordinary key stays ordinary through either shape.
    expect(strictCodes(spread(`const props: Record<string, string> = { title: "safe" };
const other: Record<string, string> = { title: "other" };
let holder: { first: Record<string, string>; second?: Record<string, string> } = { first: props };
holder = { first: other, second: props };
holder.first.title = "updated";`))).toEqual([]);
  });

  test('a container that widens to an unnamed member stays a container', () => {
    expect(strictCodes(spread(`const key = ${RUNTIME_KEY};
const props: Record<string, string> = { title: "safe" };
const slot = document.documentElement.dataset.slot ?? "wrapped";
let holder: Record<string, Record<string, string>> = { named: props };
holder = { [slot]: props };
holder[slot][key] = "widened-container";`))).toEqual(['UNSAFE_SPREAD']);
  });

  test('a container handed in by a factory is followed once it stores the object', () => {
    expect(strictCodes(spread(`const key = ${RUNTIME_KEY};
declare function makeHolder(): { inner?: Record<string, Record<string, string>> };
const props: Record<string, string> = { title: "safe" };
const holder = makeHolder();
holder.inner = props;
holder.inner![key] = "factory-container";`))).toEqual(['UNSAFE_SPREAD']);
    // …and an ordinary key written through the same member stays ordinary.
    expect(strictCodes(spread(`declare function makeHolder(): { inner?: Record<string, Record<string, string>> };
const props: Record<string, string> = { title: "safe" };
const holder = makeHolder();
holder.inner = props;
holder.inner!.title = "updated";`))).toEqual([]);
  });

  test('a member named at runtime is a container of unknowable shape', () => {
    expect(strictCodes(spread(`const key = ${RUNTIME_KEY};
const props: Record<string, string> = { title: "safe" };
const slot = document.documentElement.dataset.slot ?? "wrapped";
const holder: Record<string, Record<string, string>> = { [slot]: props };
holder[slot][key] = "computed-container";`))).toEqual(['UNSAFE_SPREAD']);
    // The same object stored under a static name keeps the ordinary write.
    expect(strictCodes(spread(`const props: Record<string, string> = { title: "safe" };
const slot = document.documentElement.dataset.slot ?? "wrapped";
const holder: Record<string, Record<string, string>> = { [slot]: props };
holder.wrapped.title = "updated";`))).toEqual([]);
  });
});

/**
 * Round-12 shapes: four routes the object took into a write while the analyzer
 * stayed silent, and the false positive that refused a spread reading an
 * independent dictionary. The rule they share: an unknown NAME is not an
 * unknown VALUE, and running out of analysis is uncertainty, never "nothing".
 */
test.describe('the reach model separates an unknown name from an unknown value', () => {
  const RUNTIME_KEY = `["data", "testid"].join(document.documentElement.dataset.separator ?? "-")`;
  const spread = (body: string): string =>
    `${body}\nexport const A = () => <main {...props} {...testIdProps("watchlist.root")}>Hello</main>;`;

  test('a tuple member replaced before the call is what the callee receives', () => {
    // `args` is a const; `args[0]` is not. Reading the initializer saw `{}`
    // while the callee received `props` and wrote a computed key into it.
    expect(strictCodes(spread(`const key = ${RUNTIME_KEY};
const props: Record<string, string> = { title: "safe" };
function decorate(obj: Record<string, string>, name: string) { obj[name] = "updated-tuple"; }
const args: [Record<string, string>, string] = [{}, key];
args[0] = props;
decorate(...args);`))).toEqual(['UNSAFE_SPREAD']);
    // The positive control: the same mutable tuple, a callee that spells its key.
    expect(strictCodes(spread(`const key = ${RUNTIME_KEY};
const props: Record<string, string> = { title: "safe" };
function decorate(obj: Record<string, string>, name: string) { obj.title = "safe-update"; void name; }
const args: [Record<string, string>, string] = [{}, key];
args[0] = props;
decorate(...args);`))).toEqual([]);
  });

  test('a member under a computed name keeps the value it stores', () => {
    // The NAME is unknown; the value (`{ props }`) is not. Dropping the whole
    // container to "unknowable" lost the nested member the write goes through.
    expect(strictCodes(spread(`const key = ${RUNTIME_KEY};
const props: Record<string, string> = { title: "safe" };
const slot = document.documentElement.dataset.slot ?? "wrapped";
const holder = { [slot]: { props } };
holder[slot].props[key] = "nested-computed";`))).toEqual(['UNSAFE_SPREAD']);
    // A computed name follows the member one level down as well.
    expect(strictCodes(spread(`const key = ${RUNTIME_KEY};
const props: Record<string, string> = { title: "safe" };
const slot = document.documentElement.dataset.slot ?? "wrapped";
const holder = { [slot]: { inner: { props } } };
holder[slot].inner.props[key] = "nested-twice";`))).toEqual(['UNSAFE_SPREAD']);
  });

  test('a destructured member is the member it picks', () => {
    expect(strictCodes(spread(`const key = ${RUNTIME_KEY};
const props: Record<string, string> = { title: "safe" };
const holder = { props };
const { props: target } = holder;
target[key] = "picked-member";`))).toEqual(['UNSAFE_SPREAD']);
    // An array pattern picks by index, and a renamed member by its property.
    expect(strictCodes(spread(`const key = ${RUNTIME_KEY};
const props: Record<string, string> = { title: "safe" };
const holder = [{ props }];
const [first] = holder;
first.props[key] = "picked-index";`))).toEqual(['UNSAFE_SPREAD']);
    // A member that stores ordinary data is not the object.
    expect(strictCodes(spread(`const key = ${RUNTIME_KEY};
const props: Record<string, string> = { title: "safe" };
const holder = { props, other: { title: "other" } };
const { other: picked } = holder;
picked.title = "updated";`))).toEqual([]);
  });

  test('a chain past the depth cap is uncertain, not empty', () => {
    expect(strictCodes(spread(`const key = ${RUNTIME_KEY};
const props: Record<string, string> = { title: "safe" };
const page = { layout: { sidebar: { contents: { panel: { view: { attrs: { props } } } } } } };
page.layout.sidebar.contents.panel.view.attrs.props[key] = "deep-container";`))).toEqual(['UNSAFE_SPREAD']);
    // Longer than the cap, with the object at the very end.
    expect(strictCodes(spread(`const key = ${RUNTIME_KEY};
const props: Record<string, string> = { title: "safe" };
const a = { b: { c: { d: { e: { f: { g: { h: { i: { j: { k: { l: { m: { n: { o: { p: { q: { props } } } } } } } } } } } } } } } } } };
a.b.c.d.e.f.g.h.i.j.k.l.m.n.o.p.q.props[key] = "deeper-than-the-cap";`))).toEqual(['UNSAFE_SPREAD']);
  });

  test('a write into an independent dictionary cannot refuse the spread', () => {
    // `dictionaries[locale][token]` is a computed READ of plain data: no member
    // of it stores the object, so nothing here can add the attribute.
    expect(strictCodes(spread(`const props = { title: "safe" };
const locale = document.documentElement.dataset.locale ?? "en";
const token = document.documentElement.dataset.token ?? "greeting";
const dictionaries: Record<string, Record<string, string>> = { en: { greeting: "Before" } };
dictionaries[locale][token] = "After";`))).toEqual([]);
    // The literal form, handed to a function that updates one spelled member.
    expect(strictCodes(spread(`const props = { title: "safe" };
const locale = document.documentElement.dataset.locale ?? "en";
const dictionaries = { [locale]: { greeting: "Before" } };
function update(input: Record<string, { greeting: string }>) { input.en.greeting = "After"; }
update(dictionaries);`))).toEqual([]);
    // A container that DOES store the object under a computed name is still a
    // write, through the same read: the escape above must not reopen the hole.
    expect(strictCodes(spread(`const key = ${RUNTIME_KEY};
const props: Record<string, string> = { title: "safe" };
const slot = document.documentElement.dataset.slot ?? "en";
const dictionaries = { [slot]: props };
dictionaries[slot][key] = "stored";`))).toEqual(['UNSAFE_SPREAD']);
  });
});

/**
 * Round-12 shapes of the member graph: the bindings a pattern can pick, the
 * rest element that collects every member a pattern does not name, and the
 * value the walk could not read. Each one is a route from the spread object to
 * a write, so each one is refused; a spelled ordinary key stays provable.
 */
test.describe('a pattern keeps the reference it picks, a rest keeps them all', () => {
  const RUNTIME_KEY = `["data", "testid"].join(document.documentElement.dataset.separator ?? "-")`;
  const spread = (body: string): string =>
    `${body}\nexport const A = () => <main {...props} {...testIdProps("watchlist.root")}>Hello</main>;`;

  test('an object rest keeps the members the pattern does not pick', () => {
    // `props` is not picked by name, so the rest object holds it: a write
    // through the rest object reaches the spread object.
    expect(strictCodes(spread(`const key = ${RUNTIME_KEY};
const props: Record<string, string> = { title: "safe" };
const dictionary: Record<string, string> = { greeting: "Before" };
const holder = { props, dictionary };
const { dictionary: picked, ...rest } = holder;
void picked;
rest.props[key] = "rest-member";`))).toEqual(['UNSAFE_SPREAD']);
    // The member the pattern DOES pick is not in the rest object, so a write
    // through the rest object to the independent dictionary hits nothing.
    expect(strictCodes(spread(`const key = ${RUNTIME_KEY};
const props: Record<string, string> = { title: "safe" };
const dictionary: Record<string, string> = { greeting: "Before" };
const holder = { props, dictionary };
const { props: extracted, ...rest } = holder;
void extracted;
rest.dictionary[key] = "After";`))).toEqual([]);
  });

  test('an array rest drops its prefix and renumbers what it collects', () => {
    // `tail[0]` is the element AFTER the one the pattern picked by position -
    // the second element, which is the spread object here.
    expect(strictCodes(spread(`const key = ${RUNTIME_KEY};
const props: Record<string, string> = { title: "safe" };
const dictionary: Record<string, string> = { greeting: "Before" };
const tuple = [{ greeting: "Before" }, props] as const;
const [first, ...tail] = tuple;
void first;
tail[0][key] = "rest-offset";`))).toEqual(['UNSAFE_SPREAD']);
    // …and when the element it collects is the dictionary, the write is
    // ordinary data: the prefix stays behind, it is not re-indexed onto it.
    expect(strictCodes(spread(`const key = ${RUNTIME_KEY};
const props: Record<string, string> = { title: "safe" };
const dictionary: Record<string, string> = { greeting: "Before" };
const tuple = [props, dictionary] as const;
const [first, ...tail] = tuple;
void first;
tail[0][key] = "After";`))).toEqual([]);
  });

  test('a nested pattern follows the member it picks', () => {
    expect(strictCodes(spread(`const key = ${RUNTIME_KEY};
const props: Record<string, string> = { title: "safe" };
const holder = { inner: { props } };
const { inner: { props: target } } = holder;
target[key] = "nested-pattern";`))).toEqual(['UNSAFE_SPREAD']);
    // An array pattern nested in an object pattern is the same route.
    expect(strictCodes(spread(`const key = ${RUNTIME_KEY};
const props: Record<string, string> = { title: "safe" };
const holder = { rows: [{ props }] };
const { rows: [first] } = holder;
first.props[key] = "nested-array";`))).toEqual(['UNSAFE_SPREAD']);
    // A nested pattern over ordinary data is not a write.
    expect(strictCodes(spread(`const props: Record<string, string> = { title: "safe" };
const holder = { inner: { props, other: { title: "x" } } };
const { inner: { other } } = holder;
other.title = "updated";`))).toEqual([]);
  });

  test('a value the walk could not read keeps every name it binds open', () => {
    // 18 nested members: past the cap, so the chain is `unknown` - it may be
    // the object, a container, or plain data, and a pattern over it inherits
    // that uncertainty instead of dropping the link.
    const literal = (levels: number): string => `${"{ a: ".repeat(levels)}{ props: {} }${" }".repeat(levels)}`;
    const chain = ["deep", ...Array.from({ length: 18 }, (_, index) => `a`), "props"].join(".");
    expect(strictCodes(spread(`const key = ${RUNTIME_KEY};
const props: Record<string, string> = { title: "safe" };
const base = ${literal(18)};
const deep = ${chain};
const { title } = deep;
title[key] = "unknown-picked";`))).toEqual(['UNSAFE_SPREAD']);
    // The same unreadable value spread into an array makes every position open.
    expect(strictCodes(spread(`const key = ${RUNTIME_KEY};
const props: Record<string, string> = { title: "safe" };
const base = ${literal(18)};
const deep = ${chain};
const args = [1, ...deep];
function decorate(obj: Record<string, string>, name: string) { obj[name] = "opaque-tuple"; }
decorate(...(args as unknown as [Record<string, string>, string]));`))).toEqual(['UNSAFE_SPREAD']);
  });
});

/**
 * Round-13 shapes of the same graph. Each one is a route the browser really
 * takes from the spread object to a write, and each one was invisible: the
 * object sat in a container reached through an ALIAS, in an object pattern's
 * DEFAULT, in the target of an ASSIGNMENT pattern, behind a GETTER, at a tuple
 * position the literal never spelled, and inside an array rest's renumbered
 * window. Beside every route sits the control that spells a safe key, so the
 * rule is bound to the write and not to the shape of the code.
 */
test.describe('a spread object travels through an alias, a default, a getter and a tuple', () => {
  const RUNTIME_KEY = `["data", "testid"].join(document.documentElement.dataset.separator ?? "-")`;
  const spread = (body: string): string =>
    `${body}\nexport const A = () => <main {...props} {...testIdProps("watchlist.root")}>Hello</main>;`;
  const head = `const key = ${RUNTIME_KEY};\nconst props: Record<string, string> = { title: "safe" };`;

  test('A: an alias of the container is the same container', () => {
    // `alias.attrs = props` stores the object where `holder.attrs` reads it:
    // an alias names the SAME container, it does not copy it.
    expect(strictCodes(spread(`${head}
const holder = { attrs: {} as Record<string, string> };
const alias = holder;
alias.attrs = props;
holder.attrs[key] = "alias-container-write";`))).toEqual(['UNSAFE_SPREAD']);
    // The control: the same alias stores the object, and the write spells a key
    // that cannot be the attribute.
    expect(strictCodes(spread(`${head}
const holder = { attrs: {} as Record<string, string> };
const alias = holder;
alias.attrs = props;
holder.attrs.title = "safe-update";`))).toEqual([]);
  });

  test('B: a destructuring default can be the object', () => {
    // `source.attrs` is undefined, so `attrs` IS props.
    expect(strictCodes(spread(`${head}
const source: { attrs?: Record<string, string> } = {};
const { attrs = props } = source;
attrs[key] = "destructuring-default";`))).toEqual(['UNSAFE_SPREAD']);
    // The control: the default is an independent object.
    expect(strictCodes(spread(`${head}
const independent: Record<string, string> = { title: "x" };
const source: { attrs?: Record<string, string> } = {};
const { attrs = independent } = source;
attrs.title = "safe-update";`))).toEqual([]);
  });

  test('C: an assignment pattern hands its target the member it picks', () => {
    expect(strictCodes(spread(`${head}
let target: Record<string, string> = {};
;({ props: target } = { props });
target[key] = "destructuring-write";`))).toEqual(['UNSAFE_SPREAD']);
    // The control: the assignment pattern picks an independent member.
    expect(strictCodes(spread(`${head}
const independent: Record<string, string> = { title: "x" };
let target: Record<string, string> = {};
;({ props: target } = { props: independent });
target.title = "safe-update";`))).toEqual([]);
  });

  test('D: a getter hands over the value it returns', () => {
    expect(strictCodes(spread(`${head}
const holder = { get attrs() { return props } };
holder.attrs[key] = "getter-container";`))).toEqual(['UNSAFE_SPREAD']);
    // The control: the getter returns an independent object.
    expect(strictCodes(spread(`${head}
const independent: Record<string, string> = { title: "x" };
const holder = { get attrs() { return independent } };
holder.attrs.title = "safe-update";`))).toEqual([]);
  });

  test('E: a tuple member written after the literal is what the call receives', () => {
    expect(strictCodes(spread(`${head}
function decorate(name: string, obj?: Record<string, string>) {
  if (obj) obj[name] = "tuple-extended";
}
const args: [string, Record<string, string>?] = [key];
args[1] = props;
decorate(...args);`))).toEqual(['UNSAFE_SPREAD']);
    // The control: the same extended tuple, a callee that writes `title`.
    expect(strictCodes(spread(`${head}
function decorate(name: string, obj?: Record<string, string>) {
  if (obj) obj.title = "safe-update";
  void name;
}
const args: [string, Record<string, string>?] = [key];
args[1] = props;
decorate(...args);`))).toEqual([]);
  });

  test('F: an array rest with a tuple extension keeps its own indices', () => {
    // `tail[0]` is index 1 of the source array, and that element is props.
    expect(strictCodes(spread(`${head}
const tuple = [{ greeting: "Before" }, props] as const;
const [first, ...tail] = tuple;
void first;
tail[0][key] = "rest-offset";`))).toEqual(['UNSAFE_SPREAD']);
    // The control: the element the rest collects is an independent object.
    expect(strictCodes(spread(`${head}
const dictionary: Record<string, string> = { greeting: "Before" };
const tuple = [props, dictionary] as const;
const [first, ...tail] = tuple;
void first;
tail[0][key] = "After";`))).toEqual([]);
  });
});

/**
 * The P2 mirror image: a rest object that already lost the spread object must
 * not be refused for writing its OWN members under a computed key. A rest of a
 * container is a new container, but the reference it kept is what can be
 * written - and only that.
 */
test.describe('a rest object without the spread object stays provable', () => {
  const head = `const key = document.documentElement.dataset.token ?? "greeting";
const props = { title: "safe" };
const dictionary: Record<string, string> = { greeting: "Before" };`;
  const spread = (body: string): string =>
    `${body}\nexport const A = () => <main {...props} {...testIdProps("watchlist.root")}>Hello</main>;`;

  test('object rest: the picked member is gone, the dictionary write is data', () => {
    expect(strictCodes(spread(`${head}
const holder = { props, dictionary };
const { props: extracted, ...rest } = holder;
void extracted;
function update(dst: typeof rest) { dst.dictionary[key] = "After"; }
update(rest);`))).toEqual([]);
    // The negative pair: with the object left inside the rest, the same write
    // reaches it.
    expect(strictCodes(spread(`${head}
const holder = { props, dictionary };
const { dictionary: picked, ...rest } = holder;
void picked;
rest.props[key] = "rest-member";`))).toEqual(['UNSAFE_SPREAD']);
  });

  test('array rest: the prefix is dropped, so tail[0] is the second element', () => {
    expect(strictCodes(spread(`${head}
const [first, ...tail] = [props, dictionary] as const;
void first;
tail[0][key] = "After";`))).toEqual([]);
    // The negative pair is the rest-offset shape above: with the object in the
    // collected window, the same write reaches it.
    expect(strictCodes(spread(`${head}
const [first, ...tail] = [dictionary, props] as const;
void first;
tail[0][key] = "rest-offset";`))).toEqual(['UNSAFE_SPREAD']);
  });
});

/**
 * The assignment pattern is the declaration pattern's twin, and the paths it
 * opens are the same: a member target, a default, and a rest window. Each one
 * is a route to the spread object, so each one is refused; the control beside
 * it binds an independent object and spells its own key.
 */
test.describe('an assignment pattern binds every target the declaration pattern would', () => {
  const RUNTIME_KEY = `["data", "testid"].join(document.documentElement.dataset.separator ?? "-")`;
  const spread = (body: string): string =>
    `${body}\nexport const A = () => <main {...props} {...testIdProps("watchlist.root")}>Hello</main>;`;
  const head = `const key = ${RUNTIME_KEY};\nconst props: Record<string, string> = { title: "safe" };`;

  test('a member target receives the object', () => {
    expect(strictCodes(spread(`${head}
const holder = { attrs: {} as Record<string, string> };
;({ props: holder.attrs } = { props });
holder.attrs[key] = "member-target";`))).toEqual(['UNSAFE_SPREAD']);
    // The control: the same member target, an independent value, a spelled key.
    expect(strictCodes(spread(`${head}
const holder = { attrs: {} as Record<string, string> };
const independent: Record<string, string> = {};
;({ props: holder.attrs } = { props: independent });
holder.attrs.title = "safe";`))).toEqual([]);
  });

  test('a default inside an assignment pattern is part of the value', () => {
    expect(strictCodes(spread(`${head}
const source: { attrs?: Record<string, string> } = {};
let target: Record<string, string> = {};
;({ attrs: target = props } = source);
target[key] = "assign-default";`))).toEqual(['UNSAFE_SPREAD']);
  });

  test('an array rest in an assignment pattern keeps the window it collects', () => {
    expect(strictCodes(spread(`${head}
const tuple = [{ greeting: "Before" }, props] as const;
let first: unknown;
let tail: unknown[] = [];
;[first, ...tail] = tuple as unknown as unknown[];
void first;
(tail[0] as Record<string, string>)[key] = "assign-array-rest";`))).toEqual(['UNSAFE_SPREAD']);
  });
});

/**
 * Two more routes of the same graph: an alias of an alias names the container,
 * and a getter with two returns can hand over either value.
 */
test.describe('an alias chain and a branching getter keep their links', () => {
  const RUNTIME_KEY = `["data", "testid"].join(document.documentElement.dataset.separator ?? "-")`;
  const spread = (body: string): string =>
    `${body}\nexport const A = () => <main {...props} {...testIdProps("watchlist.root")}>Hello</main>;`;
  const head = `const key = ${RUNTIME_KEY};\nconst props: Record<string, string> = { title: "safe" };`;

  test('an alias of an alias is still the same container', () => {
    expect(strictCodes(spread(`${head}
const holder = { attrs: {} as Record<string, string> };
const first = holder;
const second = first;
second.attrs = props;
holder.attrs[key] = "alias-chain";`))).toEqual(['UNSAFE_SPREAD']);
  });

  test('a getter hands over every value it can return', () => {
    expect(strictCodes(spread(`${head}
const other: Record<string, string> = {};
const holder = { get attrs() { if (key) return other; return props; } };
holder.attrs[key] = "getter-union";`))).toEqual(['UNSAFE_SPREAD']);
  });
});

/**
 * Round-14 shapes: the width a spread really delivers, the value a logical
 * expression hands on, a second name bound by assignment (or through a member),
 * and the receiver a getter reads. Every one of them reached the spread object
 * while the analysis saw nothing; the control beside each spells a safe key or
 * binds an independent object, so the rule stays tied to the write.
 */
test.describe('the width a spread delivers, the value a logical expression hands on', () => {
  const RUNTIME_KEY = `["data", "testid"].join(document.documentElement.dataset.separator ?? "-")`;
  const spread = (body: string): string =>
    `${body}\nexport const A = () => <main {...props} {...testIdProps("watchlist.root")}>Hello</main>;`;
  const head = `const key = ${RUNTIME_KEY};\nconst props: Record<string, string> = { title: "safe" };`;

  test('an optional tuple delivers the width it has, not the width its type allows', () => {
    // `prefix` is `[]`: `props` is the FIRST argument, the one that writes.
    expect(strictCodes(spread(`${head}
const prefix: [number?] = [];
function decorate(target: Record<string, string> | number | undefined, _unused?: unknown) {
  if (target && typeof target === "object") target[key] = "optional-tuple-width";
}
decorate(...prefix, props);`))).toEqual(['UNSAFE_SPREAD']);
    // The control: `[42]` shifts `props` onto `_unused`, which writes nothing.
    expect(strictCodes(spread(`${head}
const prefix: [number?] = [42];
function decorate(target: Record<string, string> | number | undefined, _unused?: unknown) {
  if (target && typeof target === "object") target[key] = "optional-tuple-width";
}
decorate(...prefix, props);`))).toEqual([]);
    // A member written after the literal is still a position (round 13).
    expect(strictCodes(spread(`${head}
function decorate(name: string, obj?: Record<string, string>) { if (obj) obj[name] = "tuple-extended"; }
const args: [string, Record<string, string>?] = [key];
args[1] = props;
decorate(...args);`))).toEqual(['UNSAFE_SPREAD']);
  });

  test('a logical expression that is STORED hands the object on', () => {
    // `input || {}` evaluates to `input`, and the result is written through.
    expect(strictCodes(spread(`${head}
function decorate(input?: Record<string, string>) {
  const target = input || {};
  target[key] = "logical-callee-alias";
}
decorate(props);`))).toEqual(['UNSAFE_SPREAD']);
    expect(strictCodes(spread(`${head}
function decorate(input?: Record<string, string>) {
  const target = input ?? {};
  target[key] = "logical-callee-alias";
}
decorate(props);`))).toEqual(['UNSAFE_SPREAD']);
    // The control: the same expression used only as a TEST hands nothing on.
    expect(strictCodes(spread(`${head}
function decorate(input?: Record<string, string>) {
  if (input) input.title = "safe-update";
  if ((input || {}) && input) input.title = "safe-update";
}
decorate(props);`))).toEqual([]);
  });

  test('a parameter discarded by `void` is read, not handed on', () => {
    // `void _unused;` is how a parameter says it is deliberately unused: the
    // value is evaluated and dropped, so the spread object reaches nothing.
    expect(strictCodes(spread(`${head}
const prefix: [number?] = [42];
function decorate(target: Record<string, string> | number | undefined, _unused?: unknown) {
  if (target && typeof target === "object") target.title = "safe-update";
  void _unused;
}
decorate(...prefix, props);`))).toEqual([]);
    // The control: RETURNING the same parameter is a handoff again.
    expect(strictCodes(spread(`${head}
function decorate(_value?: Record<string, string>) {
  return _value;
}
decorate(props);
void decorate;`))).toEqual(['UNSAFE_SPREAD']);
  });
});

test.describe('a second name bound by assignment or through a member is the same container', () => {
  const RUNTIME_KEY = `["data", "testid"].join(document.documentElement.dataset.separator ?? "-")`;
  const spread = (body: string): string =>
    `${body}\nexport const A = () => <main {...props} {...testIdProps("watchlist.root")}>Hello</main>;`;
  const head = `const key = ${RUNTIME_KEY};\nconst props: Record<string, string> = { title: "safe" };`;

  test('an alias bound by assignment writes the same container', () => {
    expect(strictCodes(spread(`${head}
const holder = { attrs: {} as Record<string, string> };
let alias: typeof holder;
alias = holder;
alias.attrs = props;
holder.attrs[key] = "assigned-container";`))).toEqual(['UNSAFE_SPREAD']);
    // The control: the alias is bound to an independent container.
    expect(strictCodes(spread(`${head}
const holder = { attrs: {} as Record<string, string> };
const independent = { attrs: {} as Record<string, string> };
let alias: typeof holder;
alias = independent;
alias.attrs = props;
holder.attrs.title = "safe-update";`))).toEqual([]);
  });

  test('an alias of a member writes the container that member stores', () => {
    expect(strictCodes(spread(`${head}
const holder = { attrs: {} as Record<string, string> };
const state = { holder };
const alias = state.holder;
alias.attrs = props;
state.holder.attrs[key] = "alias-member-receiver";`))).toEqual(['UNSAFE_SPREAD']);
    // The control: the member holds an independent container.
    expect(strictCodes(spread(`${head}
const independent = { attrs: {} as Record<string, string> };
const holder = { attrs: {} as Record<string, string> };
const state = { holder: independent };
const alias = state.holder;
alias.attrs = props;
holder.attrs.title = "safe-update";`))).toEqual([]);
  });

  test("a getter reads its receiver's member", () => {
    expect(strictCodes(spread(`${head}
const holder = { attrs: props, get active() { return this.attrs } };
holder.active[key] = "getter-receiver";`))).toEqual(['UNSAFE_SPREAD']);
    // The control: the getter returns an independent member of the same object.
    expect(strictCodes(spread(`${head}
const independent: Record<string, string> = { title: "x" };
const holder = { attrs: props, other: independent, get active() { return this.other } };
holder.active.title = "safe-update";`))).toEqual([]);
  });
});

test.describe('a default that cannot run is not a route to the object', () => {
  const spread = (body: string): string =>
    `${body}\nexport const A = () => <main {...props} {...testIdProps("watchlist.root")}>Hello</main>;`;
  const head = `const key = document.documentElement.dataset.token ?? "greeting";
const props = { title: "safe" };
const dictionary: Record<string, string> = { greeting: "Before" };`;

  test('a member the source always carries makes the default unreachable', () => {
    expect(strictCodes(spread(`${head}
const source = { attrs: dictionary };
const { attrs = props } = source;
;(attrs as Record<string, string>)[key] = "After";`))).toEqual([]);
    // The negative pair: `attrs` is absent, so the default really binds props.
    expect(strictCodes(spread(`${head}
const source: { attrs?: Record<string, string> } = {};
const { attrs = props } = source;
;(attrs as Record<string, string>)[key] = "destructuring-default";`))).toEqual(['UNSAFE_SPREAD']);
    // A member that is present but undefined still runs the default.
    expect(strictCodes(spread(`${head}
const source: { attrs?: Record<string, string> } = { attrs: undefined };
const { attrs = props } = source;
;(attrs as Record<string, string>)[key] = "undefined-member";`))).toEqual(['UNSAFE_SPREAD']);
  });
});
