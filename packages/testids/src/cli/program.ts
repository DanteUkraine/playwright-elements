/**
 * CLI program orchestration (node-only).
 *
 * generate (default) / check: scan the TS project, collect defineTestId and
 * defineTestIdScope declarations, validate, render deterministically, write
 * safely. migrate / discover land in stage 2.
 *
 * Exit codes: 0 success, 1 check drift, 2 arguments/declarations/incomplete,
 * 3 I/O or lock. Data goes to stdout, diagnostics to stderr.
 */

import { statSync } from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';
import { analyzeProject } from './analyze';
import { Failure, printDiagnostics, type Diagnostic } from './diagnostics';
import { discover } from './discover';
import { emit } from './emit';
import { migrate } from './migrate';
import { render } from './render';
import { resolveProject, resolveProjectRoot } from './scan';
import { loadTypescript } from './tsload';
import { byPath, validate } from './validate';

export interface RunOptions {
  command: 'generate' | 'check' | 'migrate' | 'discover';
  format: 'text' | 'json';
  project?: string;
  out?: string;
  attribute?: string;
  selectors: boolean;
  from?: string;
}

const ATTRIBUTE = /^data-[a-z][a-z0-9_-]*$/;

export async function run(options: RunOptions): Promise<void> {
  const cwd = process.cwd();
  try {
    const attribute = options.attribute ?? 'data-testid';
    if (!ATTRIBUTE.test(attribute)) {
      throw new Failure([{ code: 'ARGUMENTS', location: 'cli', message: `--attribute must be a lowercase data-* name, got "${attribute}"` }], 2);
    }
    const ts = await loadTypescript();
    const out = resolve(cwd, options.out ?? 'src/testIds/registry.generated.ts');
    if (options.command === 'migrate') {
      // migrate parses exactly one legacy file on its own (noResolve): it must
      // not be blocked by unrelated project files the compiler cannot read, by
      // a project with no scannable sources, or by a root tsconfig whose include
      // currently matches nothing - only the project root matters.
      if (!options.from) throw new Failure([{ code: 'ARGUMENTS', location: 'cli', message: 'migrate requires --from <registry.ts>' }], 2);
      const project = resolveProjectRoot(cwd, options.project);
      const from = resolve(cwd, options.from);
      const { result, issues } = migrate(ts, project.root, from);
      process.stdout.write(JSON.stringify(result, null, 2) + '\n');
      if (issues.length) {
        printDiagnostics(issues, options.format, cwd);
        process.exitCode = 2;
      }
      return;
    }
    const project = resolveProject(ts, cwd, options.project, out);
    if (!project.files.length) {
      throw new Failure(
        [{ code: 'NO_SOURCES', location: project.tsconfig ?? project.root, message: 'No TypeScript sources found to scan (tests, .d.ts, generated output and build artifacts are excluded)' }],
        2,
      );
    }
    const program = ts.createProgram({ rootNames: project.files, options: project.options as never });
    const syntaxErrors = program.getSyntacticDiagnostics();
    if (syntaxErrors.length) {
      throw new Failure(
        syntaxErrors.map((error): Diagnostic => {
          const file = error.file;
          const pos = file && error.start !== undefined ? file.getLineAndCharacterOfPosition(error.start) : undefined;
          return {
            code: 'SYNTAX',
            location: file ? `${file.fileName.replace(/\\/g, '/')}:${(pos?.line ?? 0) + 1}:${(pos?.character ?? 0) + 1}` : 'cli',
            message: ts.flattenDiagnosticMessageText(error.messageText, '\n'),
          };
        }),
        2,
      );
    }
    const { entries, scopes, diagnostics: analysisDiagnostics } = analyzeProject(ts, program, project.root, project.files);
    if (options.command === 'discover') {
      if (analysisDiagnostics.length) throw new Failure(analysisDiagnostics, 2);
      const records = discover(ts, program, project.root, project.files, [...entries].sort(byPath), out, attribute);
      process.stdout.write(JSON.stringify({ entries: records }, null, 2) + '\n');
      return;
    }
    const sortedEntries = [...entries].sort(byPath);
    const sortedScopes = [...scopes].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    let paths = new Map<string, import('./model').Entry>();
    const validationDiagnostics: import('./diagnostics').Diagnostic[] = [];
    try {
      paths = validate(sortedEntries, sortedScopes);
    } catch (error) {
      if (error instanceof Failure) validationDiagnostics.push(...error.diagnostics);
      else throw error;
    }
    const allDiagnostics = [...analysisDiagnostics, ...validationDiagnostics];
    if (allDiagnostics.length) throw new Failure(allDiagnostics, 2);
    const contents = render(sortedEntries, sortedScopes, paths, { attribute, selectors: options.selectors });
    const inputs = new Set<string>([
      ...project.files.map((f) => `${statSync(f).dev}:${statSync(f).ino}`),
      ...(project.tsconfig ? [`${statSync(project.tsconfig).dev}:${statSync(project.tsconfig).ino}`] : []),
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
