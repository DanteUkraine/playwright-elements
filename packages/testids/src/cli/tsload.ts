/**
 * Dynamic TypeScript compiler loader (node-only). The compiler is an optional
 * peer: the CLI uses the consumer project's own TypeScript and never executes
 * application code.
 *
 * The compiler API is checked, not assumed. TypeScript 7 is the native port and
 * ships without `ScriptKind`/`ScriptTarget`, so the first `ts.ScriptKind.TSX`
 * threw `Cannot read properties of undefined (reading 'TSX')` from a line with
 * no relation to the cause. A version range cannot express "has the API", so
 * the loader asks for the members it uses.
 */

import type * as TS from 'typescript';
import { fail } from './diagnostics';

export type Ts = typeof TS;

/** The compiler members the analysis uses; a compiler without them cannot run. */
const REQUIRED_API = ['createProgram', 'ScriptKind', 'ScriptTarget', 'ModuleKind', 'ModuleResolutionKind', 'JsxEmit', 'SymbolFlags'] as const;

export async function loadTypescript(): Promise<Ts> {
  let mod: unknown;
  try {
    mod = await import('typescript');
  } catch {
    return fail(
      'TYPESCRIPT_MISSING',
      'cli',
      'TypeScript compiler API is not available. Install TypeScript in the project: npm install -D typescript (or: bun add -d typescript).',
    );
  }
  const ts = ('default' in (mod as object) ? (mod as { default: Ts }).default : mod) as Ts;
  const missing = REQUIRED_API.filter((name) => (ts as unknown as Record<string, unknown>)[name] === undefined);
  if (missing.length) {
    return fail(
      'TYPESCRIPT_MISSING',
      'cli',
      `the installed TypeScript (${String(ts.version)}) does not expose the compiler API this tool is written against: missing ${missing.join(', ')}. TypeScript 7 is the native compiler and drops it — install typescript@6 (npm i -D typescript@6) and re-run.`,
    );
  }
  return ts;
}
