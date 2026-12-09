/**
 * Dynamic TypeScript compiler loader (node-only). The compiler is an optional
 * peer: the CLI uses the consumer project's own TypeScript and never executes
 * application code.
 */

import type * as TS from 'typescript';
import { fail } from './diagnostics';

export type Ts = typeof TS;

export async function loadTypescript(): Promise<Ts> {
  try {
    const mod: unknown = await import('typescript');
    return ('default' in (mod as object) ? (mod as { default: Ts }).default : mod) as Ts;
  } catch {
    return fail(
      'TYPESCRIPT_MISSING',
      'cli',
      'TypeScript compiler API is not available. Install TypeScript in the project: npm install -D typescript (or: bun add -d typescript).',
    );
  }
}
