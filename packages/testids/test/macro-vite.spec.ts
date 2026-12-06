/**
 * Macro-mode transform of the Vite adapter, at two levels:
 *
 * 1. `transformMacroModule` unit level (in-process, real TS program for the
 *    checker): dev/E2E inject the shared runtime, production strips the stamp
 *    spread at the AST level, and every invalid form yields a `file:line:col`
 *    diagnostic in BOTH lanes. Valid edge TSX (parens, adjacent/nested
 *    elements, spreads before the stamp, other props) must re-parse cleanly.
 * 2. Real `vite build` runs of the macro-app fixture (the actual build entry
 *    point): a broken stamp fails BOTH the production and the PE_TESTIDS=on
 *    lane with the diagnostic and its coordinates.
 */

import { test, expect } from '@playwright/test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import { transformMacroModule, parseJsxModule, isMacroModuleId, STAMP_RUNTIME_MODULE } from '../lib/vite/macro';
import { buildLane, namesDiagnostic } from './strict-lanes';
import { prepareFixture } from './toolchain';

/** Analyzes `code` as a TSX module; with a real checker when asked. */
const runTransform = (code: string, opts: { strip: boolean; checker?: boolean; file?: string }): ReturnType<typeof transformMacroModule> => {
  const file = opts.file ?? '/virtual/App.tsx';
  let sourceFile = parseJsxModule(ts, file, code);
  let checker: ts.TypeChecker | undefined;
  if (opts.checker) {
    const dir = mkdtempSync(join(tmpdir(), 'pe-macro-vite-'));
    try {
      writeFileSync(join(dir, 'App.tsx'), code);
      writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({
        compilerOptions: { jsx: ts.JsxEmit.ReactJSX, strict: true, skipLibCheck: true, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, noEmit: true },
        include: ['App.tsx'],
      }));
      const program = ts.createProgram([join(dir, 'App.tsx')], {
        jsx: ts.JsxEmit.ReactJSX, strict: true, skipLibCheck: true, noEmit: true,
        module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
      });
      sourceFile = program.getSourceFile(join(dir, 'App.tsx'))!;
      checker = program.getTypeChecker();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  return transformMacroModule(ts, code, file, 'data-testid', opts.strip, sourceFile, checker);
};

const VALID = `
export default function App({ rowId }: { rowId: string }) {
  const key = rowId + '/x';
  return (
    <section {...testIdProps('app.root')}>
      <button id="b" className="c" onClick={() => console.log('click')} {...testIdProps('app.button')}>Go</button>
      <ul {...{ role: 'list' }} {...testIdProps('app.list', rowId)}>
        <li {...(testIdProps('app.row', key))}><span {...testIdProps('app.rowText')}>{key}</span></li>
        <li {...testIdProps('app.row2', key)}>adjacent</li>
      </ul>
    </section>
  );
}
`;

test.describe('transformMacroModule: dev/E2E lane injects the shared runtime', () => {
  test('rewrites the callee to stampProps and imports it once; other code is untouched', () => {
    const result = runTransform(VALID, { strip: false, checker: true });
    expect(result.errors).toEqual([]);
    expect(result.stamps.map((s) => s.path).sort()).toEqual(['app.button', 'app.list', 'app.root', 'app.row', 'app.row2', 'app.rowText']);
    expect(result.code).toContain(`import { stampProps as __peStampProps } from '${STAMP_RUNTIME_MODULE}';`);
    expect(result.code).toContain("{...__peStampProps('app.root')}");
    expect(result.code).toContain("{...__peStampProps('app.list', rowId)}");
    expect(result.code).toContain('{...(__peStampProps(\'app.row\', key))}'); // transparent parens preserved
    expect(result.code).toContain("{...__peStampProps('app.rowText')}");
    // ordinary props, spreads and handlers are preserved verbatim
    expect(result.code).toContain('id="b"');
    expect(result.code).toContain("onClick={() => console.log('click')}");
    expect(result.code).toContain("{...{ role: 'list' }}");
    expect(result.code).toContain("const key = rowId + '/x';");
    // the injected helper really produces the attribute value
    const { stampProps } = require('../lib/stamp') as typeof import('../lib/stamp');
    expect(stampProps('app.list', 'tech')).toEqual({ 'data-testid': 'pe1.app.list@4:tech' });
  });

  test('picks a non-colliding import alias when the name is taken', () => {
    const code = `const __peStampProps = 1;\nexport const A = () => <div {...testIdProps('a.b')}>x</div>;\n`;
    const result = runTransform(code, { strip: false, checker: true });
    expect(result.errors).toEqual([]);
    expect(result.code).toContain('stampProps as __peStampProps$1');
    expect(result.code).toContain("{...__peStampProps$1('a.b')}");
  });
});

test.describe('transformMacroModule: production lane strips at the AST level', () => {
  test('removes the stamp spreads, keeps everything else, and the output re-parses as TSX', () => {
    const result = runTransform(VALID, { strip: true, checker: true });
    expect(result.errors).toEqual([]);
    expect(result.code).not.toContain('testIdProps');
    expect(result.code).not.toContain(STAMP_RUNTIME_MODULE);
    expect(result.code).toContain('id="b"');
    expect(result.code).toContain("onClick={() => console.log('click')}");
    expect(result.code).toContain("{...{ role: 'list' }}");
    expect(result.code).toContain("const key = rowId + '/x';");
    expect(result.code).toContain('{key}');
    // syntactically valid TSX after the edit
    const reparsed = ts.createSourceFile('/virtual/App.tsx', result.code!, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    expect(reparsed.parseDiagnostics).toEqual([]);
  });

  test('a module without stamps is returned untouched (null)', () => {
    const code = `export const A = () => <div id="x">plain</div>;\n`;
    expect(runTransform(code, { strip: true, checker: true }).code).toBeNull();
    expect(runTransform(code, { strip: false, checker: true }).code).toBeNull();
  });
});

test.describe('transformMacroModule: invalid forms fail in BOTH lanes with file:line:col', () => {
  const cases: [string, string, RegExp][] = [
    ['shadowed reserved name', `export function A(testIdProps: unknown) { return <div {...testIdProps('a.b' as never)}>x</div>; }`, /MACRO_SHADOWED/],
    ['alias', `const p = testIdProps;\nexport const A = () => <div {...p('a.b')}>x</div>;`, /MACRO_ALIAS/],
    ['call in another position', `const props = testIdProps('a.b');\nexport const A = () => <div {...props}>x</div>;`, /MACRO_CALL_POSITION/],
    ['custom component', `const Foo = (p: object) => null;\nexport const A = () => <Foo {...testIdProps('a.b')} />;`, /MACRO_NON_DOM/],
    ['two stamps on one element', `export const A = () => <div {...testIdProps('a.one')} {...testIdProps('a.two')}>x</div>;`, /MACRO_MULTIPLE/],
    ['stamp not last spread', `export const A = (p: object) => <div {...testIdProps('a.one')} {...p}>x</div>;`, /MACRO_NOT_LAST/],
    ['explicit data-testid', `export const A = () => <div data-testid="raw" {...testIdProps('a.one')}>x</div>;`, /RAW_ATTRIBUTE/],
    ['no arguments', `export const A = () => <div {...testIdProps()}>x</div>;`, /MACRO_NO_ARGUMENTS/],
    ['too many arguments', `export const A = () => <div {...testIdProps('a.b', 'k', 1)}>x</div>;`, /MACRO_TOO_MANY_ARGUMENTS/],
    ['non-literal path', `const p = 'a.b';\nexport const A = () => <div {...testIdProps(p)}>x</div>;`, /MACRO_PATH_NOT_LITERAL/],
    ['invalid path', `export const A = () => <div {...testIdProps('A.B')}>x</div>;`, /MACRO_INVALID_PATH/],
    ['reserved segment', `export const A = () => <div {...testIdProps('a.prototype')}>x</div>;`, /MACRO_INVALID_PATH/],
    ['getter read row.id', `export const A = ({ row }: { row: { id: string } }) => <div {...testIdProps('k.a', row.id)}>x</div>;`, /MACRO_KEY_FORM/],
    ['user function call', `const get = () => 'k';\nexport const A = () => <div {...testIdProps('k.b', get())}>x</div>;`, /MACRO_KEY_FORM/],
    ['template string key', `export const A = ({ id }: { id: string }) => <div {...testIdProps('k.c', \`\${id}\`)}>x</div>;`, /MACRO_KEY_FORM/],
    ['const declared after use', `export const A = ({ id }: { id: string }) => { const el = <div {...testIdProps('k.d', late)}>x</div>; const late = id; return el; };`, /MACRO_KEY_BINDING/],
    ['any-typed key', `export const A = ({ id }: any) => <div {...testIdProps('k.e', id)}>x</div>;`, /MACRO_KEY_TYPE/],
  ];
  for (const [name, code, pattern] of cases) {
    test(name, () => {
      for (const strip of [false, true]) {
        const result = runTransform(code, { strip, checker: true });
        expect(result.errors.length, `strip=${strip}`).toBeGreaterThan(0);
        expect(result.errors.map((e) => e.code).join(' ')).toMatch(pattern);
        expect(result.errors[0].location).toMatch(/\/virtual\/App\.tsx:\d+:\d+$/);
      }
    });
  }

  test('a keyed stamp without a checker is MACRO_ANALYSIS, never a silent pass', () => {
    const code = `export const A = ({ id }: { id: string }) => <div {...testIdProps('k.x', id)}>x</div>;\n`;
    const result = runTransform(code, { strip: false, checker: false });
    expect(result.errors.map((e) => e.code)).toContain('MACRO_ANALYSIS');
    // a static stamp without a checker is still fully validated syntactically
    const staticOnly = runTransform(`export const A = () => <div {...testIdProps('k.static')}>x</div>;\n`, { strip: true, checker: false });
    expect(staticOnly.errors).toEqual([]);
    expect(staticOnly.code).not.toContain('testIdProps');
  });

  test('isMacroModuleId covers tsx/jsx and skips node_modules, .d.ts and queries', () => {
    expect(isMacroModuleId('/app/src/App.tsx')).toBe(true);
    expect(isMacroModuleId('/app/src/App.tsx?v=123')).toBe(true);
    expect(isMacroModuleId('/app/src/x.jsx')).toBe(true);
    expect(isMacroModuleId('/app/node_modules/pkg/x.tsx')).toBe(false);
    expect(isMacroModuleId('/app/src/x.d.ts')).toBe(false);
    expect(isMacroModuleId('/app/src/x.ts')).toBe(false);
  });
});

test.describe('real vite build of the fixture: invalid stamp fails both lanes', () => {
  test('shadowed stamp fails production AND the PE_TESTIDS=on E2E lane with coordinates', () => {
    test.setTimeout(240_000);
    const app = prepareFixture('macro-app');
    try {
      writeFileSync(
        join(app.dir, 'src/Broken.tsx'),
        `export function Broken(testIdProps: unknown) { return <div {...testIdProps('broken.one' as never)}>x</div>; }\n`,
      );
      writeFileSync(join(app.dir, 'src/main.tsx'), `import Broken from './Broken';\nconsole.log(Broken);\n`);
      const prod = buildLane(app.dir, 'dist-prod', {});
      expect(prod.status).not.toBe(0);
      expect(namesDiagnostic(prod.output, ['MACRO_SHADOWED'])).toBe(true);
      const e2e = buildLane(app.dir, 'dist-e2e', { PE_TESTIDS: 'on' });
      expect(e2e.status).not.toBe(0);
      expect(namesDiagnostic(e2e.output, ['MACRO_SHADOWED'])).toBe(true);
    } finally {
      app.cleanup();
    }
  });
});
