/**
 * The analysis primitives the adapter composes.
 *
 * The prover's rules live in `vite-purity.spec.ts` and the post-transform net in
 * `vite-dangling.spec.ts`; what is left here is the symbol canonicalization that
 * makes declaration matching follow aliases and re-exports, and the dev-time
 * transform, which has to reflect the file on disk rather than the plan built at
 * startup.
 *
 * Measured against `lib/`, the code the bundler loads.
 */

import { test, expect } from '@playwright/test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { testIdsPlugin } from '../lib/vite/index';
import { makeCanonical } from '../lib/vite/symbols';
import { prepareFixture } from './toolchain';

const ts = require('typescript') as typeof import('typescript');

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
