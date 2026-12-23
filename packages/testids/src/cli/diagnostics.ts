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

/**
 * The refusal when a build adapter is handed the generated registry itself:
 * whatever brought it in - an import, a computed `import()`, a glob - it is
 * being bundled. This is the verdict; an import the compiler erases never
 * reaches it.
 */
export const registryBundled = (file: string): Diagnostic => ({
  code: 'MACRO_REGISTRY_IMPORT',
  location: `${file}:1:1`,
  message:
    'the generated registry is being bundled: a module of the build imports it, or reaches it by a computed import() or a glob. It is a test artifact; import it from your tests instead',
});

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
  const relativize = (loc: string): string =>
    isAbsolute(loc) ? relative(root, loc).split(sep).join('/') : loc;
  // One shape for both formats: a consumer that parses the JSON must see the
  // same `src/ids.ts:3:23` the text mode prints, or two tools disagree about the
  // same diagnostic.
  const rendered = sortedDiagnostics(diagnostics).map((issue) => ({
    ...issue,
    location: issue.location ? relativize(issue.location) : issue.location,
    related: issue.related ? relativize(issue.related) : issue.related,
  }));
  if (format === 'json') {
    process.stderr.write(JSON.stringify(rendered) + '\n');
    return;
  }
  const lines = rendered.map((issue) => {
    const location = issue.location ?? 'registry';
    const related = issue.related ? ` (see ${issue.related})` : '';
    return `${location} [${issue.code}] ${issue.message}${related}`;
  });
  process.stderr.write(lines.join('\n') + '\n');
}
