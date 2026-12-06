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
import { render, renderStamps } from './render';
import { resolveProject, resolveProjectRoot } from './scan';
import { analyzeStamps, dedupeStamps, validateStamps, type StampRecord } from './stamps';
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
  /** Macro mode: the reserved testIdProps JSX stamp is the single declaration source. */
  macro: boolean;
}

const ATTRIBUTE = /^data-[a-z][a-z0-9_-]*$/;

export async function run(options: RunOptions): Promise<void> {
  const cwd = process.cwd();
  try {
    const attribute = options.attribute ?? 'data-testid';
    if (!ATTRIBUTE.test(attribute)) {
      throw new Failure([{ code: 'ARGUMENTS', location: 'cli', message: `--attribute must be a lowercase data-* name, got "${attribute}"` }], 2);
    }
    if (options.macro && attribute !== 'data-testid') {
      // The reserved JSX stamp has no attribute argument, so macro mode can only
      // stamp data-testid; declaring another attribute in the generated registry
      // made the registry, the E2E lane and the selectors disagree.
      throw new Failure(
        [{
          code: 'ARGUMENTS',
          location: 'cli',
          message: `--attribute ${JSON.stringify(attribute)} cannot be combined with --macro: the testIdProps stamp always writes data-testid, so a registry declaring another attribute would disagree with the DOM; drop the flag, or generate without --macro to use a custom attribute`,
        }],
        2,
      );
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
    // One program per project in the tree: a monorepo's subprojects can map the
    // same alias to different modules, so each is analyzed with its own
    // resolution context. A declarations file shared by several projects is
    // deduplicated by declaration site, and syntax/analysis diagnostics by
    // their coordinates, so the result does not depend on the reference order.
    const programs: { program: import('typescript').Program; files: readonly string[] }[] = [];
    const syntaxDiagnostics: Diagnostic[] = [];
    const seenSyntax = new Set<string>();
    const entries: import('./model').Entry[] = [];
    const scopes: import('./model').Scope[] = [];
    const stamps: StampRecord[] = [];
    const stampDiagnostics: Diagnostic[] = [];
    const analysisDiagnostics: Diagnostic[] = [];
    const seenDeclarations = new Set<string>();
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
        if (seenSyntax.has(key)) continue;
        seenSyntax.add(key);
        syntaxDiagnostics.push(diagnostic);
      }
      programs.push({ program, files: sub.files });
      const analysis = analyzeProject(ts, program, project.root, sub.files, seenDeclarations);
      entries.push(...analysis.entries);
      scopes.push(...analysis.scopes);
      analysisDiagnostics.push(...analysis.diagnostics);
      if (options.macro) {
        const checker = program.getTypeChecker();
        for (const file of sub.files) {
          if (!/\.[jt]sx$/.test(file)) continue;
          const sourceFile = program.getSourceFile(file);
          if (!sourceFile) continue;
          const stampResult = analyzeStamps(ts, sourceFile, checker, file, attribute);
          stamps.push(...stampResult.stamps);
          stampDiagnostics.push(...stampResult.diagnostics);
        }
      }
    }
    if (syntaxDiagnostics.length) {
      throw new Failure(syntaxDiagnostics, 2);
    }
    const uniqueDiagnostics = [
      ...new Map(analysisDiagnostics.map((d) => [`${d.code}|${d.location}|${d.message}|${d.related ?? ''}`, d])).values(),
    ];
    if (options.command === 'discover') {
      if (uniqueDiagnostics.length) throw new Failure(uniqueDiagnostics, 2);
      const sortedEntries = [...entries].sort(byPath);
      const records = [];
      const seenRecords = new Set<string>();
      for (const { program, files } of programs) {
        for (const record of discover(ts, program, project.root, files, sortedEntries, out, attribute)) {
          // The candidate VALUE is part of the identity: one element can carry
          // several candidates (`data-testid="first" {...testIdProps(sid('second'))}`),
          // and only a byte-identical record from a shared file analyzed in two
          // subprojects deduplicates.
          const key = `${record.location}|${record.element}|${record.status}|${record.path?.join('.') ?? ''}|${record.key ?? ''}|${record.candidate?.type ?? ''}|${record.candidate?.value ?? ''}|${record.reason ?? ''}`;
          if (seenRecords.has(key)) continue;
          seenRecords.add(key);
          records.push(record);
        }
      }
      process.stdout.write(JSON.stringify({ entries: records.sort((a, b) => (a.location < b.location ? -1 : a.location > b.location ? 1 : 0)) }, null, 2) + '\n');
      return;
    }
    if (options.macro) {
      if (entries.length || scopes.length) {
        const first = entries[0] ?? scopes[0];
        throw new Failure(
          [{
            code: 'LEGACY_DECLARATION',
            location: first.location,
            message:
              'macro mode treats the testIdProps JSX stamp as the single source of test ID declaration, but defineTestId/defineTestIdScope declarations were also found in the scanned sources; migrate them to JSX stamps first (generate-registry migrate converts a legacy handwritten registry)',
          }],
          2,
        );
      }
      // A file included by two referenced tsconfigs is analyzed twice; that is
      // ONE declaration site, not a duplicate path.
      const macroDiagnostics = [...uniqueDiagnostics, ...stampDiagnostics, ...validateStamps(dedupeStamps(stamps))];
      if (macroDiagnostics.length) throw new Failure(macroDiagnostics, 2);
      const contents = renderStamps(stamps, { attribute, selectors: options.selectors });
      const inputs = new Set<string>([
        ...project.files.map((f) => `${statSync(f).dev}:${statSync(f).ino}`),
        ...project.projects.flatMap((sub) => (sub.tsconfig ? [`${statSync(sub.tsconfig).dev}:${statSync(sub.tsconfig).ino}`] : [])),
      ]);
      emit(project.root, out, inputs, contents, options.command === 'check');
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
    const allDiagnostics = [...uniqueDiagnostics, ...validationDiagnostics];
    if (allDiagnostics.length) throw new Failure(allDiagnostics, 2);
    const contents = render(sortedEntries, sortedScopes, paths, { attribute, selectors: options.selectors });
    const inputs = new Set<string>([
      ...project.files.map((f) => `${statSync(f).dev}:${statSync(f).ino}`),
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
