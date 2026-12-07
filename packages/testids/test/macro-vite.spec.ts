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
import { cpSync, mkdirSync, readFileSync } from 'node:fs';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import { transformMacroModule, parseJsxModule, isMacroModuleId, STAMP_RUNTIME_MODULE } from '../lib/vite/macro';
import { BIN } from './cli-fixture';
import { buildLane, distText, namesDiagnostic } from './strict-lanes';
import { prepareFixture } from './toolchain';
import { testIdsPlugin } from '../lib/vite';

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

test.describe('macro mode refuses the options it cannot honour', () => {
  test('a custom attribute is refused instead of being silently ignored', () => {
    // The reserved stamp has no attribute argument: the old combination built a
    // project whose registry said `testIdAttribute = "data-qa"` while the E2E
    // lane stamped `data-testid` and the selectors read `data-testid`.
    expect(() => testIdsPlugin({ macro: true, attribute: 'data-qa' })).toThrow(/always stamps data-testid/);
    expect(() => testIdsPlugin({ macro: true, attribute: 'data-testid' })).not.toThrow();
    expect(() => testIdsPlugin({ strip: 'strict', attribute: 'data-qa' })).not.toThrow();
  });
});

test.describe('the policed attribute in macro mode is case-insensitive and spread-aware', () => {
  const cases: [string, string, string][] = [
    ['uppercase JSX attribute', `export const A = () => <b DATA-TESTID="old">Hello</b>;`, 'RAW_ATTRIBUTE'],
    ['mixed-case JSX attribute', `export const A = () => <b Data-TestId="old" {...testIdProps("a.b")}>x</b>;`, 'RAW_ATTRIBUTE'],
    ['const-bound spread carrying the attribute', `const props = { "data-testid": "old" };\nexport const A = () => <main {...props} {...testIdProps("a.b")}>x</main>;`, 'RAW_ATTRIBUTE'],
    ['inline spread carrying the attribute', `export const A = () => <main {...{ DATA_TESTID: 'x', 'data-testid': 'old' }} {...testIdProps("a.b")}>x</main>;`, 'RAW_ATTRIBUTE'],
  ];
  for (const [name, code, code_] of cases) {
    test(name, () => {
      for (const strip of [false, true]) {
        const result = runTransform(code, { strip, checker: true });
        expect(result.errors.map((error) => error.code), `strip=${strip}`).toContain(code_);
        expect(result.errors[0].location).toMatch(/:\d+:\d+$/);
      }
    });
  }

  test('ordinary props and readable spreads keep working; an unprovable DOM spread does not', () => {
    const code = `const props = { title: 'safe' };\nexport const A = () => <main {...props} {...testIdProps("a.b")}>x</main>;`;
    for (const strip of [false, true]) {
      const result = runTransform(code, { strip, checker: true });
      expect(result.errors).toEqual([]);
      // The ordinary spread and its position survive untouched.
      expect(result.code).toContain("{...props}");
    }
    // A parameter spread on a DOM element can carry the attribute under a
    // runtime-computed key, so BOTH lanes refuse it instead of shipping it.
    const opaque = `export const A = (p: object) => <main {...p} {...testIdProps("a.b")}>x</main>;`;
    for (const strip of [false, true]) {
      const errors = runTransform(opaque, { strip, checker: true }).errors;
      expect(errors.map((error) => error.code), `strip=${strip}`).toEqual(['UNSAFE_SPREAD']);
      expect(errors[0].message).toMatch(/omitTestIdAttribute/);
      expect(errors[0].location).toMatch(/:\d+:\d+$/);
    }
    // On a component the same spread is ordinary prop forwarding.
    const component = `const Card = (p: object) => null;\nexport const A = (p: object) => <Card {...p} />;`;
    for (const strip of [false, true]) {
      expect(runTransform(component, { strip, checker: true }).errors).toEqual([]);
    }
  });
});

test.describe('real builds: macro mode judges the whole project in BOTH lanes', () => {
  test('a spread key built at runtime fails BOTH lanes naming the key', () => {
    test.setTimeout(240_000);
    const app = prepareFixture('macro-app');
    try {
      // The attribute name only exists at render time, so no artifact scan can
      // see it: the analysis has to refuse the spread itself.
      writeFileSync(
        join(app.dir, 'src/Computed.tsx'),
        `const attr = ['data', 'testid'].join('-');\nconst props = { [attr]: 'runtime-marker' };\nexport const Computed = () => <main {...props} {...testIdProps('computed.root')}>x</main>;\n`,
      );
      for (const [out, env] of [['dist-prod', {}], ['dist-e2e', { PE_TESTIDS: 'on' }]] as const) {
        const build = buildLane(app.dir, out, env);
        expect(build.status, build.output).not.toBe(0);
        expect(build.output).toContain('RAW_ATTRIBUTE');
        expect(build.output).toContain('src/Computed.tsx');
        expect(build.output).toMatch(/computed at runtime/);
      }
    } finally {
      app.cleanup();
    }
  });

  test('a legacy defineTestId declaration fails BOTH lanes with the CLI diagnostic', () => {
    test.setTimeout(240_000);
    const app = prepareFixture('macro-app');
    try {
      writeFileSync(
        join(app.dir, 'src/legacy.ts'),
        `import { defineTestId } from '@playwright-elements/testids';\nexport const legacyTitle = defineTestId('legacy.title');\nexport const legacyLength = legacyTitle.length;\n`,
      );
      for (const [out, env] of [['dist-prod', {}], ['dist-e2e', { PE_TESTIDS: 'on' }]] as const) {
        const build = buildLane(app.dir, out, env);
        expect(build.status, build.output).not.toBe(0);
        expect(build.output).toContain('LEGACY_DECLARATION');
        expect(build.output).toContain('src/legacy.ts');
      }
    } finally {
      app.cleanup();
    }
  });

  test('a production module importing the generated registry or the package root fails the production build', () => {
    test.setTimeout(240_000);
    const app = prepareFixture('macro-app');
    try {
      // The registry ships the codec and the path table, and the package root
      // re-exports the whole test runtime (CJS, so nothing is tree-shaken).
      const gen = spawnSync(process.execPath, [BIN, 'generate', '--macro'], { cwd: app.dir, encoding: 'utf8', timeout: 60_000 });
      expect(gen.status, gen.stderr).toBe(0);
      const mainFile = join(app.dir, 'src/main.tsx');
      const main = readFileSync(mainFile, 'utf8');
      writeFileSync(
        join(app.dir, 'src/RegistryUser.tsx'),
        `import { ids } from './testIds/registry.generated';\nimport { testIds } from '@playwright-elements/testids';\nexport const RegistryUser = () => <b title={testIds.anySelector()}>{ids.watchlist.root}</b>;\n`,
      );
      writeFileSync(mainFile, `import { RegistryUser } from './RegistryUser';\n${main.replace('render(<App />)', 'render(<><App /><RegistryUser /></>)')}`);
      const prod = buildLane(app.dir, 'dist-prod', {});
      expect(prod.status, prod.output).not.toBe(0);
      expect(prod.output).toContain('MACRO_REGISTRY_IMPORT');
      expect(prod.output).toContain('src/RegistryUser.tsx');
      expect(prod.output).toContain('MACRO_RUNTIME_IMPORT');
      // The E2E lane may import the registry: it is the typed oracle of the test build.
      const e2e = buildLane(app.dir, 'dist-e2e', { PE_TESTIDS: 'on' });
      expect(e2e.status, e2e.output).toBe(0);
    } finally {
      app.cleanup();
    }
  });

  test('a stamp in a file no tsconfig includes fails the build with the coordinates and how to include it', () => {
    test.setTimeout(240_000);
    const app = prepareFixture('macro-app');
    try {
      // tsconfig has include: ["src"], so `extra/` is outside the program: the
      // CLI never sees it, hence the typed registry cannot contain its path.
      mkdirSync(join(app.dir, 'extra'), { recursive: true });
      writeFileSync(
        join(app.dir, 'extra/View.tsx'),
        `export default function View() { return <div {...testIdProps('watchlist.extra')}>extra</div>; }\n`,
      );
      const mainFile = join(app.dir, 'src/main.tsx');
      const main = readFileSync(mainFile, 'utf8');
      writeFileSync(
        mainFile,
        `import View from '../extra/View';\n${main.replace('render(<App />)', 'render(<><App /><View /></>)')}`,
      );
      for (const [out, env] of [['dist-prod', {}], ['dist-e2e', { PE_TESTIDS: 'on' }]] as const) {
        const build = buildLane(app.dir, out, env);
        expect(build.status, build.output).not.toBe(0);
        expect(build.output).toContain('MACRO_OUT_OF_PROJECT');
        expect(build.output).toContain('extra/View.tsx');
        expect(build.output).toContain('watchlist.extra');
        expect(build.output).toMatch(/include/);
      }
    } finally {
      app.cleanup();
    }
  });

  test('a duplicate stamp in a file the bundle never imports fails production and the E2E lane', () => {
    test.setTimeout(240_000);
    const app = prepareFixture('macro-app');
    try {
      // Nothing imports this module: a transform-only check never saw it, so
      // both builds returned 0 while the CLI reported DUPLICATE_PATH.
      writeFileSync(join(app.dir, 'src/Unused.tsx'), `export const Unused = () => <div {...testIdProps('watchlist.root')}>x</div>;\n`);
      const prod = buildLane(app.dir, 'dist-prod', {});
      expect(prod.status).not.toBe(0);
      expect(namesDiagnostic(prod.output, ['DUPLICATE_PATH'])).toBe(true);
      expect(prod.output).toContain('src/App.tsx');
      const e2e = buildLane(app.dir, 'dist-e2e', { PE_TESTIDS: 'on' });
      expect(e2e.status).not.toBe(0);
      expect(namesDiagnostic(e2e.output, ['DUPLICATE_PATH'])).toBe(true);
    } finally {
      app.cleanup();
    }
  });

  test('a test attribute written in public/ fails the production build only', () => {
    test.setTimeout(240_000);
    const app = prepareFixture('macro-app');
    try {
      mkdirSync(join(app.dir, 'public'), { recursive: true });
      writeFileSync(join(app.dir, 'public/legacy.html'), '<!doctype html>\n<div data-testid="stale-public">Hello</div>\n');
      const prod = buildLane(app.dir, 'dist-prod', {});
      expect(prod.status).not.toBe(0);
      expect(namesDiagnostic(prod.output, ['RETAINED_ATTRIBUTE'])).toBe(true);
      expect(prod.output).toContain('public/legacy.html:2');
      // The E2E lane keeps attributes by design, so the same page is legal there.
      const e2e = buildLane(app.dir, 'dist-e2e', { PE_TESTIDS: 'on' });
      expect(e2e.status).toBe(0);
    } finally {
      app.cleanup();
    }
  });

  test('a referenced subproject key is checked with its OWN alias target', () => {
    test.setTimeout(240_000);
    const app = prepareFixture('macro-subprojects');
    try {
      // `app/src/App.tsx` reads `keyValue: RowKey` where the app maps
      // `@domain` to `RowKey = string`; the root maps it to `number`. The merged
      // options of the root would refuse a key `tsc -p app` accepts.
      const prod = buildLane(app.dir, 'dist-prod', {});
      expect(prod.status, prod.output).toBe(0);
      const artifacts = distText(app.dir, 'dist-prod');
      expect(artifacts).not.toContain('data-testid');
      expect(artifacts).not.toContain('pe1.sub.root');
      const e2e = buildLane(app.dir, 'dist-e2e', { PE_TESTIDS: 'on' });
      expect(e2e.status, e2e.output).toBe(0);
      // The key is application state, so the E2E lane carries the codec and the
      // path, not a precomputed value; production carries neither.
      const e2eArtifacts = distText(app.dir, 'dist-e2e');
      expect(e2eArtifacts).toContain('sub.row');
      expect(e2eArtifacts).toContain('data-testid');
    } finally {
      app.cleanup();
    }
  });

  test('an out-of-project TSX module with a computed spread fails BOTH lanes', () => {
    test.setTimeout(240_000);
    const app = prepareFixture('macro-app');
    try {
      // `include: ["src"]` leaves `extra/` outside the program; the module is
      // still bundled, and the stamp-only branch used to skip the rest of the
      // analyzer's diagnostics. The attributed key only exists at render time.
      mkdirSync(join(app.dir, 'extra'), { recursive: true });
      writeFileSync(
        join(app.dir, 'extra/View.tsx'),
        `const attr = ['data', 'testid'].join(document.documentElement.dataset.separator ?? '-');\n` +
          `const props = { [attr]: 'outside-raw', title: 'Outside' };\n` +
          `export default function View() { return <aside {...props}>Outside</aside>; }\n`,
      );
      const mainFile = join(app.dir, 'src/main.tsx');
      const main = readFileSync(mainFile, 'utf8');
      writeFileSync(
        mainFile,
        `import View from '../extra/View';\n${main.replace('render(<App />)', 'render(<><App /><View /></>)')}`,
      );
      for (const [out, env] of [['dist-prod', {}], ['dist-e2e', { PE_TESTIDS: 'on' }]] as const) {
        const build = buildLane(app.dir, out, env);
        expect(build.status, build.output).not.toBe(0);
        expect(build.output).toContain('RAW_ATTRIBUTE');
        expect(build.output).toContain('extra/View.tsx');
        expect(build.output).toMatch(/computed at runtime/);
      }
    } finally {
      app.cleanup();
    }
  });

  test('a dynamic import of the test runtime fails production; a type-only import builds', () => {
    test.setTimeout(240_000);
    const app = prepareFixture('macro-app');
    try {
      const mainFile = join(app.dir, 'src/main.tsx');
      const main = readFileSync(mainFile, 'utf8');
      // A type-only import exists only for typing and is erased by the build.
      writeFileSync(
        join(app.dir, 'src/typed.ts'),
        `import type { TestId } from '@playwright-elements/testids/builder';\n` +
          `export type Row = TestId<'watchlist.root'>;\n` +
          `export const typed = 'typed';\n`,
      );
      writeFileSync(mainFile, `import { typed } from './typed';\nvoid typed;\n${main}`);
      const typed = buildLane(app.dir, 'dist-typed', {});
      // `import type` is erased: the build accepts a module whose only package
      // reference exists for the compiler.
      expect(typed.status, typed.output).toBe(0);

      // The dynamic import loads the same runtime in its own chunk.
      writeFileSync(
        join(app.dir, 'src/dynamic.ts'),
        `export async function start() {\n` +
          `  const { stampId } = await import('@playwright-elements/testids/stamp');\n` +
          `  return stampId('review.extra');\n` +
          `}\n`,
      );
      writeFileSync(mainFile, `import { start } from './dynamic';\nvoid start();\n${main}`);
      const prod = buildLane(app.dir, 'dist-prod', {});
      expect(prod.status, prod.output).not.toBe(0);
      expect(prod.output).toContain('MACRO_RUNTIME_IMPORT');
      expect(prod.output).toContain('src/dynamic.ts');
      // The E2E lane may load the stamp runtime: that is what it tests.
      const e2e = buildLane(app.dir, 'dist-e2e', { PE_TESTIDS: 'on' });
      expect(e2e.status, e2e.output).toBe(0);
    } finally {
      app.cleanup();
    }
  });

  test('an explicit helper argument on a DOM element fails BOTH lanes', () => {
    test.setTimeout(240_000);
    const app = prepareFixture('macro-app');
    try {
      // `omitTestIdAttribute(props, undefined, false)` keeps the attribute
      // unless the adapter rewrites THAT call; it rewrites only the one-argument
      // form, so the spread is refused instead of trusted.
      writeFileSync(
        join(app.dir, 'src/Own.tsx'),
        `import { omitTestIdAttribute } from '@playwright-elements/testids/strippable';\n` +
          `export function Own({ rest }: { rest: Record<string, unknown> }) {\n` +
          `  return <article {...omitTestIdAttribute(rest, undefined, false)}>Own</article>;\n` +
          `}\n`,
      );
      const mainFile = join(app.dir, 'src/main.tsx');
      const main = readFileSync(mainFile, 'utf8');
      writeFileSync(
        mainFile,
        `import { Own } from './Own';\n${main.replace('render(<App />)', 'render(<><App /><Own rest={{}} /></>)')}`,
      );
      for (const [out, env] of [['dist-prod', {}], ['dist-e2e', { PE_TESTIDS: 'on' }]] as const) {
        const build = buildLane(app.dir, out, env);
        expect(build.status, build.output).not.toBe(0);
        expect(build.output).toContain('UNSAFE_SPREAD');
        expect(build.output).toContain('one-argument form');
        expect(build.output).toContain('src/Own.tsx');
      }
    } finally {
      app.cleanup();
    }
  });
});

test.describe('the production graph audit resolves what a specifier really reaches', () => {
  const aliasConfig = (target: string): string =>
    `import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { testIdsPlugin } from '@playwright-elements/testids/vite';

export default defineConfig({
  plugins: [testIdsPlugin({ macro: true }), react()],
  resolve: { alias: { '@stampRuntime': '${target}' } },
  build: { sourcemap: true },
});
`;

  test('the package runtime reached through a Vite alias is refused in production only', () => {
    test.setTimeout(240_000);
    const app = prepareFixture('macro-app');
    try {
      // The specifier says nothing: only its RESOLVED target is the package
      // runtime, and the literal-text audit saw neither.
      writeFileSync(join(app.dir, 'vite.config.ts'), aliasConfig('@playwright-elements/testids/stamp'));
      writeFileSync(
        join(app.dir, 'src/Extra.ts'),
        `import { stampId } from '@stampRuntime';\nexport const extra = stampId('review.extra');\n`,
      );
      const mainFile = join(app.dir, 'src/main.tsx');
      writeFileSync(
        mainFile,
        `import { createRoot } from 'react-dom/client';\nimport App from './App';\nimport { extra } from './Extra';\n\ncreateRoot(document.getElementById('root')!).render(<><App /><span>{extra}</span></>);\n`,
      );

      const prod = buildLane(app.dir, 'dist-prod', {});
      expect(prod.status, prod.output).not.toBe(0);
      expect(namesDiagnostic(prod.output, ['MACRO_RUNTIME_IMPORT'])).toBe(true);
      expect(prod.output).toContain('@stampRuntime');
      expect(prod.output).toMatch(/aliased to/);
      expect(prod.output).toContain('src/Extra.ts');

      // The E2E lane keeps the runtime, and the alias resolves to the codec.
      const e2e = buildLane(app.dir, 'dist-e2e', { PE_TESTIDS: 'on' });
      expect(e2e.status, e2e.output).toBe(0);
      expect(distText(app.dir, 'dist-e2e')).toContain('review.extra');
    } finally {
      app.cleanup();
    }
  });

  test('an alias that resolves to the allowed strip module is not a runtime import', () => {
    test.setTimeout(240_000);
    const app = prepareFixture('macro-app');
    try {
      writeFileSync(join(app.dir, 'vite.config.ts'), aliasConfig('@playwright-elements/testids/strippable'));
      const prod = buildLane(app.dir, 'dist-prod', {});
      // The app never imports the alias: the audit must not refuse a specifier
      // it never saw, and the fixture builds as usual.
      expect(prod.status, prod.output).toBe(0);
      expect(distText(app.dir, 'dist-prod')).not.toContain('data-testid');
    } finally {
      app.cleanup();
    }
  });

  test('a RegExp alias is resolved, not searched for in the module text', () => {
    test.setTimeout(240_000);
    const app = prepareFixture('macro-app');
    try {
      // `find` is a RegExp, so there is no text to look for: the plain `.ts`
      // module that re-exports through the alias used to be skipped entirely,
      // and the codec shipped with a green build.
      writeFileSync(
        join(app.dir, 'vite.config.ts'),
        `import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { testIdsPlugin } from '@playwright-elements/testids/vite';

export default defineConfig({
  plugins: [testIdsPlugin({ macro: true }), react()],
  resolve: { alias: [{ find: /^@runtime$/, replacement: '@playwright-elements/testids/stamp' }] },
  build: { sourcemap: true },
});
`,
      );
      writeFileSync(join(app.dir, 'src/Extra.ts'), `export { stampId } from '@runtime';\n`);
      writeFileSync(
        join(app.dir, 'src/main.tsx'),
        `import { createRoot } from 'react-dom/client';\nimport App from './App';\nimport { stampId } from './Extra';\n\ncreateRoot(document.getElementById('root')!).render(<><App /><span>{stampId('review.extra')}</span></>);\n`,
      );

      const prod = buildLane(app.dir, 'dist-prod', {});
      expect(prod.status, prod.output).not.toBe(0);
      expect(namesDiagnostic(prod.output, ['MACRO_RUNTIME_IMPORT'])).toBe(true);
      expect(prod.output).toContain('@runtime');
      expect(prod.output).toContain('src/Extra.ts');
      expect(prod.output).toMatch(/aliased to/);

      // The E2E lane keeps the runtime, so the alias still resolves there.
      const e2e = buildLane(app.dir, 'dist-e2e', { PE_TESTIDS: 'on' });
      expect(e2e.status, e2e.output).toBe(0);
      expect(distText(app.dir, 'dist-e2e')).toContain('review.extra');
    } finally {
      app.cleanup();
    }
  });

  test('a virtual module another plugin resolves to the runtime is refused', () => {
    test.setTimeout(240_000);
    const app = prepareFixture('macro-app');
    try {
      // Nothing in the project spells the package: the specifier is virtual and
      // the resolution belongs to another plugin, so only the finished module
      // graph shows that the codec is in the bundle.
      writeFileSync(
        join(app.dir, 'vite.config.ts'),
        `import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { testIdsPlugin } from '@playwright-elements/testids/vite';

const virtualRuntime = (): Plugin => ({
  name: 'virtual-stamp-runtime',
  async resolveId(source, importer) {
    if (source !== 'virtual:stamp-runtime') return null;
    return this.resolve('@playwright-elements/testids/stamp', importer, { skipSelf: true });
  },
});

export default defineConfig({
  plugins: [testIdsPlugin({ macro: true }), virtualRuntime(), react()],
  build: { sourcemap: true },
});
`,
      );
      writeFileSync(join(app.dir, 'src/Extra.ts'), `export { stampId } from 'virtual:stamp-runtime';\n`);
      writeFileSync(
        join(app.dir, 'src/main.tsx'),
        `import { createRoot } from 'react-dom/client';\nimport App from './App';\nimport { stampId } from './Extra';\n\ncreateRoot(document.getElementById('root')!).render(<><App /><span>{stampId('review.extra')}</span></>);\n`,
      );

      const prod = buildLane(app.dir, 'dist-prod', {});
      expect(prod.status, prod.output).not.toBe(0);
      expect(namesDiagnostic(prod.output, ['MACRO_RUNTIME_IMPORT'])).toBe(true);
      expect(prod.output).toContain('virtual:stamp-runtime');
      expect(prod.output).toContain('src/Extra.ts');

      const e2e = buildLane(app.dir, 'dist-e2e', { PE_TESTIDS: 'on' });
      expect(e2e.status, e2e.output).toBe(0);
      expect(distText(app.dir, 'dist-e2e')).toContain('review.extra');
    } finally {
      app.cleanup();
    }
  });

  test('a `?raw` copy of a module carrying a stamp fails the production build', () => {
    test.setTimeout(240_000);
    const app = prepareFixture('macro-app');
    try {
      writeFileSync(
        join(app.dir, 'src/Raw.tsx'),
        `export const Raw = () => <b {...testIdProps('watchlist.rawSecret')}>Fixture</b>;\n`,
      );
      // A marker-free module: the visible label spells a stamp call as TEXT, and
      // a `?raw` copy of it must keep Vite's semantics.
      writeFileSync(join(app.dir, 'src/Plain.ts'), `export const plain = 'Example testIdProps(example)';\n`);
      const mainFile = join(app.dir, 'src/main.tsx');
      writeFileSync(
        mainFile,
        `import { createRoot } from 'react-dom/client';\nimport App from './App';\nimport raw from './Raw.tsx?raw';\nimport plain from './Plain.ts?raw';\n\ncreateRoot(document.getElementById('root')!).render(<><App /><pre>{raw}{plain}</pre></>);\n`,
      );

      const prod = buildLane(app.dir, 'dist-prod', {});
      expect(prod.status, prod.output).not.toBe(0);
      expect(namesDiagnostic(prod.output, ['UNANALYZED_MODULE'])).toBe(true);
      expect(prod.output).toContain('src/Raw.tsx?raw');
      // The safe copy is not the reason for the failure.
      expect(prod.output).not.toContain('Plain.ts?raw');
    } finally {
      app.cleanup();
    }
  });

  test('a marker-free module keeps its ?raw semantics and the visible text still ships', () => {
    test.setTimeout(240_000);
    const app = prepareFixture('macro-app');
    try {
      writeFileSync(join(app.dir, 'src/Plain.ts'), `export const plain = 'Example testIdProps(example)';\n`);
      const mainFile = join(app.dir, 'src/main.tsx');
      writeFileSync(
        mainFile,
        `import { createRoot } from 'react-dom/client';\nimport App from './App';\nimport plain from './Plain.ts?raw';\n\ncreateRoot(document.getElementById('root')!).render(<><App /><pre>{plain}</pre></>);\n`,
      );
      const prod = buildLane(app.dir, 'dist-prod', {});
      expect(prod.status, prod.output).toBe(0);
      const artifacts = distText(app.dir, 'dist-prod');
      // The label is data: it reaches the artifact as text, and no stamp does.
      expect(artifacts).toContain('Example testIdProps(example)');
      expect(artifacts).not.toContain('data-testid');
      expect(artifacts).not.toContain('pe1.');
    } finally {
      app.cleanup();
    }
  });
});

/**
 * Round-10 reproductions: the two modules the production audit could not see,
 * each of which shipped the test runtime or the stamp SOURCE into the artifact
 * while the build stayed green.
 */
test.describe('the production audit judges every module the bundle really holds', () => {
  test('a second installed copy of the package is the same runtime', () => {
    test.setTimeout(240_000);
    const app = prepareFixture('macro-app');
    try {
      // `npm install pe-copy@file:…tgz` puts a physically different copy of this
      // package under a folder that is not its name. Both copies declare the
      // same manifest name, so the directory of the copy the plugin was loaded
      // from is not what decides what belongs to the package.
      cpSync(
        join(app.dir, 'node_modules/@playwright-elements/testids'),
        join(app.dir, 'node_modules/pe-copy'),
        { recursive: true, dereference: true },
      );
      const manifest = JSON.parse(readFileSync(join(app.dir, 'node_modules/pe-copy/package.json'), 'utf8')) as {
        name: string;
      };
      expect(manifest.name, 'the copy keeps the published name').toBe('@playwright-elements/testids');
      writeFileSync(join(app.dir, 'src/Extra.ts'), `export { stampId } from 'pe-copy/stamp';\n`);
      writeFileSync(
        join(app.dir, 'src/main.tsx'),
        `import { createRoot } from 'react-dom/client';\nimport App from './App';\nimport { stampId } from './Extra';\n\ncreateRoot(document.getElementById('root')!).render(<><App /><span>{stampId('review.extra')}</span></>);\n`,
      );

      const prod = buildLane(app.dir, 'dist-prod', {});
      expect(prod.status, prod.output).not.toBe(0);
      expect(namesDiagnostic(prod.output, ['MACRO_RUNTIME_IMPORT'])).toBe(true);
      // The diagnostic names the copy the author installed, not the plugin's own.
      expect(prod.output).toContain('node_modules/pe-copy/');
      expect(prod.output).toContain('pe-copy/stamp');
      expect(distText(app.dir, 'dist-prod')).not.toContain('review.extra');

      // The E2E lane keeps the runtime, so the copy resolves and renders there.
      const e2e = buildLane(app.dir, 'dist-e2e', { PE_TESTIDS: 'on' });
      expect(e2e.status, e2e.output).toBe(0);
      expect(distText(app.dir, 'dist-e2e')).toContain('review.extra');
    } finally {
      app.cleanup();
    }
  });

  /** A real app whose Vite root is `src/`, with `shared/` as a sibling directory. */
  const outsideRoot = (app: { dir: string }): void => {
    writeFileSync(
      join(app.dir, 'vite.config.ts'),
      `import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { testIdsPlugin } from '@playwright-elements/testids/vite';

export default defineConfig({
  root: 'src',
  plugins: [testIdsPlugin({ macro: true }), react()],
  build: { sourcemap: true },
});
`,
    );
    writeFileSync(
      join(app.dir, 'src/index.html'),
      '<!doctype html>\n<html>\n  <head><meta charset="utf-8" /><title>outside</title></head>\n  <body><div id="root"></div><script type="module" src="/main.tsx"></script></body>\n</html>\n',
    );
    mkdirSync(join(app.dir, 'shared'), { recursive: true });
  };

  test('a `?raw` copy of a module OUTSIDE the Vite root ships its stamp source', () => {
    test.setTimeout(240_000);
    const app = prepareFixture('macro-app');
    try {
      outsideRoot(app);
      // The root is `src/`; Vite happily reads a sibling file and ships its TEXT.
      writeFileSync(
        join(app.dir, 'shared/Stamped.tsx'),
        `export const Stamped = () => <b {...testIdProps('review.sharedSecret')}>Shared</b>;\n`,
      );
      writeFileSync(
        join(app.dir, 'src/main.tsx'),
        `import { createRoot } from 'react-dom/client';\nimport App from './App';\nimport raw from '../shared/Stamped.tsx?raw';\n\ncreateRoot(document.getElementById('root')!).render(<><App /><pre>{raw}</pre></>);\n`,
      );

      const prod = buildLane(app.dir, 'dist-prod', {});
      expect(prod.status, prod.output).not.toBe(0);
      expect(namesDiagnostic(prod.output, ['UNANALYZED_MODULE'])).toBe(true);
      expect(prod.output).toContain('shared/Stamped.tsx?raw');
      expect(prod.output, 'the coordinate is the import, not the query id').toContain('src/main.tsx:3');
      const artifacts = distText(app.dir, 'src/dist-prod');
      expect(artifacts).not.toContain('review.sharedSecret');
      expect(artifacts).not.toContain('testIdProps');
    } finally {
      app.cleanup();
    }
  });

  test('a marker-free module outside the root keeps its ?raw semantics', () => {
    test.setTimeout(240_000);
    const app = prepareFixture('macro-app');
    try {
      outsideRoot(app);
      writeFileSync(join(app.dir, 'shared/Plain.ts'), `export const plain = 'Example testIdProps(example)';\n`);
      writeFileSync(
        join(app.dir, 'src/main.tsx'),
        `import { createRoot } from 'react-dom/client';\nimport App from './App';\nimport plain from '../shared/Plain.ts?raw';\n\ncreateRoot(document.getElementById('root')!).render(<><App /><pre>{plain}</pre></>);\n`,
      );
      const prod = buildLane(app.dir, 'dist-prod', {});
      expect(prod.status, prod.output).toBe(0);
      const artifacts = distText(app.dir, 'src/dist-prod');
      // A label that merely spells the macro name is data, not a stamp.
      expect(artifacts).toContain('Example testIdProps(example)');
      expect(artifacts).not.toContain('data-testid');
      expect(artifacts).not.toContain('pe1.');
    } finally {
      app.cleanup();
    }
  });
});

/**
 * Round-11: the raw audit followed the Vite root but not the two other places
 * verbatim text really comes from — an explicitly imported file of an installed
 * dependency (`@demo/shared-widget/Fixture.tsx?raw`), and a source file in
 * `public/`, which Vite copies into the output directory. Both shipped a stamp
 * call and its path into a production build that finished with status 0.
 */
test.describe('the raw audit covers what Vite copies, wherever it lives', () => {
  /** A real package inside the fixture's node_modules, with the given files. */
  const installWidget = (dir: string, files: Readonly<Record<string, string>>): void => {
    const root = join(dir, 'node_modules/@demo/shared-widget');
    mkdirSync(root, { recursive: true });
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: '@demo/shared-widget',
        version: '1.0.0',
        exports: { './Fixture.tsx': './Fixture.tsx', './Plain.ts': './Plain.ts' },
      }),
    );
    for (const [name, source] of Object.entries(files)) writeFileSync(join(root, name), source);
  };

  test('a `?raw` copy of an installed dependency file cannot ship its stamp', () => {
    test.setTimeout(240_000);
    const app = prepareFixture('macro-app');
    try {
      installWidget(app.dir, {
        'Fixture.tsx': `export const Fixture = () => <aside {...testIdProps('review.packageSecret')}>Shared</aside>;\n`,
        'Plain.ts': `export const plain = 'Example testIdProps(example)';\n`,
      });
      writeFileSync(
        join(app.dir, 'src/main.tsx'),
        `import { createRoot } from 'react-dom/client';
import App from './App';
import raw from '@demo/shared-widget/Fixture.tsx?raw';

createRoot(document.getElementById('root')!).render(<><App /><pre>{raw}</pre></>);
`,
      );

      const prod = buildLane(app.dir, 'dist-prod', {});
      expect(prod.status, prod.output).not.toBe(0);
      expect(namesDiagnostic(prod.output, ['UNANALYZED_MODULE'])).toBe(true);
      // The diagnostic names the dependency file that ships, and the import.
      expect(prod.output).toContain('node_modules/@demo/shared-widget/Fixture.tsx?raw');
      expect(prod.output).toContain('src/main.tsx:3');
      const artifacts = distText(app.dir, 'dist-prod');
      expect(artifacts).not.toContain('review.packageSecret');
      expect(artifacts).not.toContain('testIdProps');

      // The E2E lane keeps Vite's `?raw` semantics: the text really is data there.
      const e2e = buildLane(app.dir, 'dist-e2e', { PE_TESTIDS: 'on' });
      expect(e2e.status, e2e.output).toBe(0);
      expect(distText(app.dir, 'dist-e2e')).toContain('review.packageSecret');

      // The control: the same package, a file with no test-ID markers.
      writeFileSync(
        join(app.dir, 'src/main.tsx'),
        `import { createRoot } from 'react-dom/client';
import App from './App';
import plain from '@demo/shared-widget/Plain.ts?raw';

createRoot(document.getElementById('root')!).render(<><App /><pre>{plain}</pre></>);
`,
      );
      const plain = buildLane(app.dir, 'dist-plain', {});
      expect(plain.status, plain.output).toBe(0);
      expect(distText(app.dir, 'dist-plain')).toContain('Example testIdProps(example)');
    } finally {
      app.cleanup();
    }
  });

  test('a stamped source file in public/ is refused instead of copied', () => {
    test.setTimeout(240_000);
    const app = prepareFixture('macro-app');
    try {
      mkdirSync(join(app.dir, 'public'), { recursive: true });
      writeFileSync(
        join(app.dir, 'public/fixture.tsx'),
        `export const Fixture = () => <b {...testIdProps('review.publicSecret')}>Public</b>;\n`,
      );
      writeFileSync(join(app.dir, 'public/helper.js'), `export const helper = (value) => value;\n`);

      const prod = buildLane(app.dir, 'dist-prod', {});
      expect(prod.status, prod.output).not.toBe(0);
      expect(namesDiagnostic(prod.output, ['UNANALYZED_MODULE'])).toBe(true);
      expect(prod.output).toContain('public/fixture.tsx');
      // The build stopped before Vite copied the directory.
      const artifacts = distText(app.dir, 'dist-prod');
      expect(artifacts).not.toContain('review.publicSecret');

      // A public source file WITHOUT test-ID markers is ordinary static data.
      writeFileSync(join(app.dir, 'public/fixture.tsx'), `export const value = 1;\n`);
      const plain = buildLane(app.dir, 'dist-plain', {});
      expect(plain.status, plain.output).toBe(0);
      expect(distText(app.dir, 'dist-plain')).toContain('value = 1');
    } finally {
      app.cleanup();
    }
  });
});
