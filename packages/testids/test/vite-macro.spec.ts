/**
 * The transform helpers the adapters share, as units.
 *
 * `parseModule` and `parseJsxModule` decide the script kind from the file
 * extension, and getting it wrong is silent: a `.js` module parsed as TS rejects
 * valid JSX, and a `.ts` module parsed as TSX accepts markup TypeScript would
 * refuse. Both functions were only ever reached through a real build, so the
 * per-extension table was asserted nowhere.
 *
 * `inProject` and the helper pinning are the two refusals that depend on where a
 * module came from rather than what it says, which is why they need a caller
 * that says so explicitly.
 */

import { test, expect } from '@playwright/test';
import { forceHelperModule, parseJsxModule, parseModule, transformMacroModule } from '../src/vite/macro';
import { loadTypescript, type Ts } from '../src/cli/tsload';

const JSX = 'export const v = () => <p>hello</p>;\n';

/**
 * The script kind the parser was given, by name (`TS`, `TSX`, `JS`, `JSX`).
 *
 * `languageVariant` cannot answer this: TypeScript reports the JSX variant for
 * `.js` as well, so it does not distinguish `ScriptKind.JS` from
 * `ScriptKind.JSX` - and that distinction is the whole job of the extension
 * table. `scriptKind` on the parsed file is the choice itself.
 */
const scriptKindOf = async (name: string, jsxModule = false): Promise<string> => {
  const ts: Ts = await loadTypescript();
  const source = jsxModule ? parseJsxModule(ts, name, JSX) : parseModule(ts, name, JSX);
  return ts.ScriptKind[(source as unknown as { scriptKind: number }).scriptKind];
};

/** Transforms one module, with the project membership the caller decides. */
const transform = async (code: string, strip: boolean, inProject = true) => {
  const ts: Ts = await loadTypescript();
  const sourceFile = ts.createSourceFile('view.tsx', code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  return transformMacroModule(ts, code, 'view.tsx', 'data-testid', strip, sourceFile, undefined, inProject);
};

test.describe('the script kind follows the extension', () => {
  test('parseModule reads a TSX or JSX module as JSX', async () => {
    expect(await scriptKindOf('a.tsx')).toBe('TSX');
    expect(await scriptKindOf('a.jsx')).toBe('JSX');
  });

  test('parseModule reads TypeScript and plain JavaScript without JSX', async () => {
    // `.js` is ScriptKind.JS, not JSX: markup there is a syntax error, and the
    // adapter asks for JSX explicitly where that is what it wants.
    expect(await scriptKindOf('a.ts')).toBe('TS');
    expect(await scriptKindOf('a.js')).toBe('JS');
  });

  test('parseModule sends .mjs and .cjs to JavaScript, like every other extension test', async () => {
    // These two used to fall through to the TS default: the `.js` branch tested
    // `/\.js$/`, without the `[cm]?` prefix every other extension test in the
    // package carries.
    expect(await scriptKindOf('a.mjs')).toBe('JS');
    expect(await scriptKindOf('a.cjs')).toBe('JS');
  });

  test('parseJsxModule reads every JavaScript extension as JSX', async () => {
    // Next.js compiles JSX in a `.js` module, so the adapter asks for JSX by
    // hand instead of letting the extension decide.
    expect(await scriptKindOf('a.js', true)).toBe('JSX');
    expect(await scriptKindOf('a.jsx', true)).toBe('JSX');
    expect(await scriptKindOf('a.mjs', true)).toBe('JSX');
    expect(await scriptKindOf('a.cjs', true)).toBe('JSX');
    expect(await scriptKindOf('a.tsx', true)).toBe('TSX');
    expect(await scriptKindOf('a.mts', true)).toBe('TSX');
  });

  test('a .ts module given markup is a syntax error, which is why the kind matters', async () => {
    const ts: Ts = await loadTypescript();
    const asTypeScript = parseModule(ts, 'a.ts', JSX);
    const asTsx = parseModule(ts, 'a.tsx', JSX);
    expect(asTypeScript.parseDiagnostics).toHaveLength(1);
    expect(asTsx.parseDiagnostics).toEqual([]);
  });
});

test.describe('the helper is pinned only when a checker can prove it', () => {
  test('a module that never mentions the helper is left as written', async () => {
    const ts: Ts = await loadTypescript();
    expect(forceHelperModule(ts, 'export const a = 1;\n', 'data-testid', true)).toBeNull();
  });

  test('a module that mentions it is still left alone with no checker', async () => {
    // Without a program the callee cannot be proven to be this package's, so no
    // edit is invented - the same rule the analysis applies to a spread.
    const ts: Ts = await loadTypescript();
    const code = "import { omitTestIdAttribute } from '@playwright-elements/testids/strippable';\nexport const a = (p) => omitTestIdAttribute(p);\n";
    expect(forceHelperModule(ts, code, 'data-testid', true)).toBeNull();
  });
});

test.describe('the transform answers for the project it was given', () => {
  test('a stamp outside every tsconfig is refused with the code that names the fix', async () => {
    const result = await transform("export const v = () => <p {...testIdProps('board.header')} />;\n", true, false);
    expect(result.errors.map((error) => error.code)).toEqual(['MACRO_OUT_OF_PROJECT']);
    expect(result.errors[0].message).toContain('tsconfig');
  });

  test('the same file inside the project is stripped instead of refused', async () => {
    const result = await transform("export const v = () => <p {...testIdProps('board.header')} />;\n", true, true);
    expect(result.errors).toEqual([]);
    expect(result.code).not.toContain('testIdProps');
  });

  test('a keeping build picks an alias the module does not already use', async () => {
    // The rewrite has to stay hygienic: a module that already binds the default
    // alias would otherwise capture the imported helper.
    const code = "const __peStampProps = 1;\nexport const v = () => <p {...testIdProps('board.header')} />;\n";
    const result = await transform(code, false);
    expect(result.errors).toEqual([]);
    expect(result.code).toContain('__peStampProps$1');
  });
});
