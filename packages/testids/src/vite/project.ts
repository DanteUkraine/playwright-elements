/**
 * The whole-project analysis a build adapter runs before it transforms a module
 * (node-only), shared by the esbuild and Next.js adapters.
 *
 * Every file of every subproject is read once with its subproject's checker:
 * the path grammar, duplicate sites, `stampId` calls and hand-written DOM
 * writes are judged here, so a build fails with `file:line:col` before any
 * module is rewritten. What it returns per file - the program, the checker and
 * the forwarding matcher of the subproject that read it - is what the per-module
 * transform needs to prove a keyed stamp.
 */

import { dirname, resolve as resolvePath } from 'node:path';
import type { Diagnostic } from '../cli/diagnostics';
import { analyzeDomWrites } from '../cli/dom-writes';
import { resolveForwardEntries, unresolvedForwardDiagnostics, type ForwardEntry, type ForwardMatcher, type ForwardResolution } from '../cli/forward';
import { GENERATOR_HEADER } from '../cli/header';
import { resolveProject } from '../cli/scan';
import { analyzeStampCalls } from '../cli/stamp-calls';
import { analyzeStamps, dedupeStamps, validateStamps, type StampRecord } from '../cli/stamps';
import type { Ts } from '../cli/tsload';
import { isMacroModuleId, MACRO_DEFAULT_ATTRIBUTE } from './macro';
import { pathKey } from './paths';

/** One analysed file, with the subproject state that read it. */
export interface ProjectModule {
  readonly program: import('typescript').Program;
  readonly sourceFile: import('typescript').SourceFile;
  readonly checker: import('typescript').TypeChecker;
  readonly forward: ForwardMatcher;
}

export interface ProjectAnalysis {
  readonly diagnostics: Diagnostic[];
  /** Keyed by `pathKey`. */
  readonly modules: Map<string, ProjectModule>;
  readonly stamps: StampRecord[];
}

/** The rules one module is held to on its own, and the paths it declares. */
export function analyzeModule(
  ts: Ts,
  sourceFile: import('typescript').SourceFile,
  checker: import('typescript').TypeChecker,
  file: string,
  forward: ForwardMatcher,
): { diagnostics: Diagnostic[]; stamps: StampRecord[] } {
  const diagnostics = analyzeDomWrites(ts, sourceFile, file, MACRO_DEFAULT_ATTRIBUTE);
  const stamps: StampRecord[] = [];
  if (isMacroModuleId(file)) {
    const result = analyzeStamps(ts, sourceFile, checker, file, MACRO_DEFAULT_ATTRIBUTE, forward);
    diagnostics.push(...result.diagnostics);
    stamps.push(...result.stamps);
  }
  // The generated registry mirrors these declarations; it is not one of them.
  if (sourceFile.text.startsWith(GENERATOR_HEADER)) return { diagnostics, stamps };
  // A `stampId` call in a plain module declares a path exactly like a JSX
  // stamp does; the registry is built from both. The CLI always ran this
  // pass, the adapter did not, so a duplicate across the two forms built.
  const calls = analyzeStampCalls(ts, sourceFile, checker, file);
  diagnostics.push(...calls.diagnostics);
  stamps.push(...calls.stamps);
  return { diagnostics, stamps };
}

/** `skip` leaves out files the build writes itself (Next.js generates `.ts` under its dist directory). */
export function analyzeMacroProject(
  ts: Ts,
  root: string,
  registry: string,
  forward: readonly ForwardEntry[],
  skip: (file: string) => boolean = () => false,
): ProjectAnalysis {
  const diagnostics: Diagnostic[] = [];
  const modules = new Map<string, ProjectModule>();
  const stamps: StampRecord[] = [];
  const resolutions: ForwardResolution[] = [];
  const spec = resolveProject(ts, root, undefined, registry || undefined);
  for (const sub of spec.projects) {
    if (!sub.files.length) continue;
    const program = ts.createProgram({ rootNames: [...sub.files], options: sub.options as never });
    const checker = program.getTypeChecker();
    const forwarding = resolveForwardEntries(ts, program, spec.root, forward);
    resolutions.push(forwarding);
    for (const file of sub.files) {
      if (skip(file)) continue;
      const sourceFile = program.getSourceFile(file);
      if (!sourceFile) continue;
      modules.set(pathKey(file), { program, sourceFile, checker, forward: forwarding.matches });
      const result = analyzeModule(ts, sourceFile, checker, file, forwarding.matches);
      diagnostics.push(...result.diagnostics);
      stamps.push(...result.stamps);
    }
  }
  const deduped = dedupeStamps(stamps);
  diagnostics.push(...validateStamps(deduped));
  diagnostics.push(...unresolvedForwardDiagnostics(forward, resolutions, spec.root));
  return { diagnostics, modules, stamps: deduped };
}

/** Resolves a module specifier written in `file` to the file it names, or undefined. */
export type SpecifierResolver = (specifier: string, file: string) => string | undefined;

/** A resolver that follows the program's own module resolution: `paths` aliases and `.js` specifiers included. */
export const programResolver =
  (ts: Ts, program: import('typescript').Program): SpecifierResolver =>
  (specifier, file) =>
    ts.resolveModuleName(specifier, file, program.getCompilerOptions(), ts.sys).resolvedModule?.resolvedFileName;

const SCRIPT_EXTENSION = /\.([cm]?)jsx?$/;

/** The files a relative specifier can name: as written, with a TS extension, or a `.js` one swapped for it. */
const relativeTargets = (specifier: string, file: string): string[] => {
  const target = resolvePath(dirname(file), specifier);
  const swapped = SCRIPT_EXTENSION.test(target) ? [target.replace(SCRIPT_EXTENSION, '.$1ts'), target.replace(SCRIPT_EXTENSION, '.$1tsx')] : [];
  return [target, `${target}.ts`, `${target}.tsx`, ...swapped];
};

/**
 * The diagnostic when a module reaches the generated registry: an import, a
 * re-export, an `import x = require()`, or a dynamic `import()` / `require()`
 * of a string literal. Each specifier is resolved through `resolve` when the
 * module's program is known, and as a relative path otherwise.
 */
export function importsRegistry(
  ts: Ts,
  sourceFile: import('typescript').SourceFile,
  file: string,
  registryFile: string,
  resolve?: SpecifierResolver,
): Diagnostic | undefined {
  const reaches = (specifier: string): boolean => {
    const resolved = resolve?.(specifier, file);
    if (resolved !== undefined && pathKey(resolved) === registryFile) return true;
    return specifier.startsWith('.') && relativeTargets(specifier, file).some((target) => pathKey(target) === registryFile);
  };
  let found: import('typescript').Node | undefined;
  const visit = (node: import('typescript').Node): void => {
    if (found) return;
    let specifier: import('typescript').Expression | undefined;
    // `import type`, `export type … from` and `import type x = require()` are erased: they reach nothing at run time.
    if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) specifier = node.moduleSpecifier;
    else if (ts.isExportDeclaration(node) && !node.isTypeOnly) specifier = node.moduleSpecifier;
    else if (ts.isImportEqualsDeclaration(node) && !node.isTypeOnly && ts.isExternalModuleReference(node.moduleReference)) specifier = node.moduleReference.expression;
    else if (
      ts.isCallExpression(node) &&
      node.arguments.length >= 1 &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
    ) {
      specifier = node.arguments[0];
    }
    if (specifier && ts.isStringLiteralLike(specifier) && reaches(specifier.text)) {
      found = node;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  if (!found) return undefined;
  const pos = sourceFile.getLineAndCharacterOfPosition(found.getStart(sourceFile));
  return {
    code: 'MACRO_REGISTRY_IMPORT',
    location: `${file}:${pos.line + 1}:${pos.character + 1}`,
    message: 'the generated registry is a test artifact: app code must not import it, or the module that reads test IDs ships to production. Import it from your tests instead',
  };
}

/** Diagnostics as one indented block, each with its other coordinate when it has one. */
export const formatDiagnostics = (diagnostics: readonly Diagnostic[]): string =>
  diagnostics
    // `related` is the other declaration site of a duplicate, or the second
    // half of a conflict: without it the reader sees one of the two coordinates
    // the diagnostic exists to give them.
    .map((d) => `  ${d.location ?? 'build'} [${d.code}] ${d.message}${d.related ? ` (see ${d.related})` : ''}`)
    .join('\n');
