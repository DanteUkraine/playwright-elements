/**
 * Shared normalized model for the generate-registry CLI (node-only).
 *
 * Normalized record: { path, kind, type, valueOrPrefix, aliases, keySamples,
 * keyCodec, origin }. The pipeline is collect -> validate -> render -> write.
 */

export type Key = string | number;
export type KeyCodec = readonly ('string' | 'number')[];
export type EntryType = 'static' | 'factory' | 'bare';
export type ScopeMode = 'exact' | 'family';

export interface Alias {
  readonly target: readonly string[];
  readonly reason: string;
}

export interface Entry {
  readonly path: readonly string[];
  readonly type: EntryType;
  readonly value?: string;
  readonly prefix?: string;
  readonly kind?: string;
  readonly kindMode?: 'generic';
  readonly sharedKind?: true;
  readonly note?: string;
  readonly aliases?: readonly Alias[];
  readonly keySamples?: readonly (Key | readonly Key[])[];
  readonly keyCodec?: KeyCodec;
  /** `file:line:col` of the declaration, relative to the project root. */
  readonly location: string;
}

export interface Scope {
  readonly name: string;
  readonly parent: readonly string[];
  readonly target: readonly string[];
  readonly parentMode: ScopeMode;
  readonly mode: ScopeMode;
  readonly location: string;
}

/** Modules whose exports are recognized as test-id declarations. */
export const DECLARATION_MODULES = new Set([
  '@playwright-elements/testids',
  '@playwright-elements/testids/builder',
  '@playwright-elements/testids/registry',
  'playwright-elements/testids',
]);

/**
 * The ownership header the CLI writes. Re-exported from `header.ts` rather than
 * spelled again: the analyzer recognises a generated module by this exact
 * string, so a second copy is a copy that can drift away from the writer.
 */
export { GENERATOR_HEADER } from '../cli/header';

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
export const RESERVED_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

export const isIdentifierSegment = (value: unknown): value is string =>
  typeof value === 'string' && IDENTIFIER.test(value) && !RESERVED_SEGMENTS.has(value);

/** Splits a dot-separated declaration path into validated segments. */
export const splitPath = (path: string): string[] | undefined => {
  const segments = path.split('.');
  return segments.every(isIdentifierSegment) && segments.length <= 64 && segments.length > 0
    ? segments
    : undefined;
}
