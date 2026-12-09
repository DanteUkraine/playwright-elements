/**
 * CLI diagnostics plumbing (node-only).
 *
 * Every failure carries a stable code, a `file:line:col` location (or a JSON
 * path), a message, and optionally the related location of a conflicting
 * declaration. Exit codes: 0 success, 1 check drift, 2 arguments/declarations/
 * incomplete migration, 3 I/O or lock.
 */

import { isAbsolute, relative, sep } from 'node:path';
import process from 'node:process';

export interface Diagnostic {
  readonly code: string;
  readonly location?: string;
  readonly message: string;
  readonly related?: string;
}

export class Failure extends Error {
  readonly diagnostics: readonly Diagnostic[];
  readonly status: number;

  constructor(diagnostics: readonly Diagnostic[], status = 2) {
    super(diagnostics[0]?.message ?? 'generate-registry failed');
    this.name = 'Failure';
    this.diagnostics = diagnostics;
    this.status = status;
  }
}

export function fail(code: string, location: string, message: string, status = 2): never {
  throw new Failure([{ code, location, message }], status);
}

/** Sorts diagnostics deterministically (location, code, message). */
export function sortedDiagnostics(diags: readonly Diagnostic[]): Diagnostic[] {
  return [...diags].sort((a, b) => {
    const loc = (a.location ?? '') < (b.location ?? '') ? -1 : (a.location ?? '') > (b.location ?? '') ? 1 : 0;
    if (loc !== 0) return loc;
    if (a.code !== b.code) return a.code < b.code ? -1 : 1;
    return a.message < b.message ? -1 : a.message > b.message ? 1 : 0;
  });
}

/** Renders diagnostics to stderr as text or JSON. */
export function printDiagnostics(
  diagnostics: readonly Diagnostic[],
  format: 'text' | 'json',
  root: string,
): void {
  if (format === 'json') {
    process.stderr.write(JSON.stringify(sortedDiagnostics(diagnostics)) + '\n');
    return;
  }
  const relativize = (loc: string): string =>
    isAbsolute(loc) ? relative(root, loc).split(sep).join('/') : loc;
  const lines = sortedDiagnostics(diagnostics).map((issue) => {
    const location = issue.location ? relativize(issue.location) : 'registry';
    const related = issue.related ? ` (see ${relativize(issue.related)})` : '';
    return `${location} [${issue.code}] ${issue.message}${related}`;
  });
  process.stderr.write(lines.join('\n') + '\n');
}
