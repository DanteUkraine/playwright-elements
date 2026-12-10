/**
 * CLI orchestration (node-only): `generate` and `check`.
 *
 * Both commands scan the TypeScript project for the reserved `testIdProps` JSX
 * stamp, validate the paths across the whole project and render one module.
 * `generate` writes it; `check` is read-only and exits 1 when it is missing or
 * out of date.
 *
 * Exit codes: 0 success, 1 check drift, 2 arguments/declarations, 3 I/O or lock.
 * Data goes to stdout, diagnostics to stderr.
 */

import { statSync } from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';
import { Failure, printDiagnostics, type Diagnostic } from './diagnostics';
import { analyzeDomWrites } from './dom-writes';
import { emit } from './emit';
import { renderStamps } from './render-stamps';
import { resolveProject } from './scan';
import { analyzeStampCalls } from './stamp-calls';
import { analyzeStamps, dedupeStamps, validateStamps, type StampRecord } from './stamps';
import { loadTypescript } from './tsload';

export interface RunOptions {
  command: 'generate' | 'check';
  format: 'text' | 'json';
  project?: string;
  out?: string;
  attribute?: string;
}

const ATTRIBUTE = /^data-[a-z][a-z0-9_-]*$/;

export async function run(options: RunOptions): Promise<void> {
  const cwd = process.cwd();
  try {
    const attribute = options.attribute ?? 'data-testid';
    if (!ATTRIBUTE.test(attribute)) {
      throw new Failure(
        [{ code: 'ARGUMENTS', location: 'cli', message: `--attribute must be a lowercase data-* name, got ${JSON.stringify(attribute)}` }],
        2,
      );
    }
    const ts = await loadTypescript();
    const out = resolve(cwd, options.out ?? 'src/testIds/registry.generated.ts');
    const project = resolveProject(ts, cwd, options.project, out);
    if (!project.files.length) {
      throw new Failure(
        [{ code: 'NO_SOURCES', location: project.tsconfig ?? project.root, message: 'No TypeScript sources found to scan (tests, .d.ts, generated output and build artifacts are excluded)' }],
        2,
      );
    }
    const stamps: StampRecord[] = [];
    const syntaxDiagnostics: Diagnostic[] = [];
    const stampDiagnostics: Diagnostic[] = [];
    const seen = new Set<string>();
    for (const sub of project.projects) {
      if (!sub.files.length) continue;
      const program = ts.createProgram({ rootNames: [...sub.files], options: sub.options as never });
      for (const error of program.getSyntacticDiagnostics()) {
        const file = error.file;
        const pos = file && error.start !== undefined ? file.getLineAndCharacterOfPosition(error.start) : undefined;
        const diagnostic: Diagnostic = {
          code: 'SYNTAX',
          location: file ? `${file.fileName.replace(/\\/g, '/')}:${(pos?.line ?? 0) + 1}:${(pos?.character ?? 0) + 1}` : 'cli',
          message: ts.flattenDiagnosticMessageText(error.messageText, '\n'),
        };
        const key = `${diagnostic.location}|${diagnostic.message}`;
        if (seen.has(key)) continue;
        seen.add(key);
        syntaxDiagnostics.push(diagnostic);
      }
      const checker = program.getTypeChecker();
      for (const file of sub.files) {
        if (!/\.[jt]sx?$/.test(file)) continue;
        const sourceFile = program.getSourceFile(file);
        if (!sourceFile) continue;
        // The stamp is a JSX spread; only a TSX/JSX module can carry one.
        if (/\.[jt]sx$/.test(file)) {
          const result = analyzeStamps(ts, sourceFile, checker, file, attribute);
          stamps.push(...result.stamps);
          stampDiagnostics.push(...result.diagnostics);
        }
        // The second form is a plain call, so any module can declare with it.
        const calls = analyzeStampCalls(ts, sourceFile, checker, file);
        stamps.push(...calls.stamps);
        stampDiagnostics.push(...calls.diagnostics);
        // A hand-written attribute is refused wherever it appears: in a JSX
        // module the stamp analysis already covers it, and this covers the rest.
        stampDiagnostics.push(...analyzeDomWrites(ts, sourceFile, file, attribute));
      }
    }
    if (syntaxDiagnostics.length) throw new Failure(syntaxDiagnostics, 2);
    const diagnostics = [
      ...new Map(
        [...stampDiagnostics, ...validateStamps(dedupeStamps(stamps))].map((d) => [`${d.code}|${d.location}|${d.message}`, d]),
      ).values(),
    ];
    if (diagnostics.length) throw new Failure(diagnostics, 2);
    const contents = renderStamps(stamps, { attribute });
    // Every scanned file and tsconfig is an input: writing the output over one
    // of them would destroy a source, so `emit` refuses it by inode.
    const inputs = new Set<string>([
      ...project.files.map((file) => `${statSync(file).dev}:${statSync(file).ino}`),
      ...project.projects.flatMap((sub) => (sub.tsconfig ? [`${statSync(sub.tsconfig).dev}:${statSync(sub.tsconfig).ino}`] : [])),
    ]);
    emit(project.root, out, inputs, contents, options.command === 'check');
  } catch (error) {
    if (error instanceof Failure) {
      printDiagnostics(error.diagnostics, options.format, cwd);
      process.exitCode = error.status;
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    printDiagnostics([{ code: 'IO', message }], options.format, cwd);
    process.exitCode = 3;
  }
}
