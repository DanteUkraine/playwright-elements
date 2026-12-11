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

export interface RenderOptions {
  readonly attribute: string;
  readonly selectors: boolean;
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

export const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export const pathKey = (path: readonly string[]): string => path.join('.');

export const isIdentifierSegment = (value: unknown): value is string =>
  typeof value === 'string' && IDENTIFIER.test(value) && !RESERVED_SEGMENTS.has(value);

/** Splits a dot-separated declaration path into validated segments. */
export const splitPath = (path: string): string[] | undefined => {
  const segments = path.split('.');
  return segments.every(isIdentifierSegment) && segments.length <= 64 && segments.length > 0
    ? segments
    : undefined;
}

/** JSON.stringify plus U+2028/U+2029 escaping — safe TS string literal. */
export const quoted = (value: string): string =>
  JSON.stringify(value).replace(/[\u2028\u2029]/g, (char) =>
    char === '\u2028' ? '\\u2028' : '\\u2029',
  );

export const isKey = (value: unknown): value is Key =>
  typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value));

/** The brand (kind) of an entry: explicit kind, else the dot-joined path; generic mode has none. */
export const kindOf = (entry: Entry): string | undefined =>
  entry.kindMode === 'generic' ? undefined : entry.kind ?? pathKey(entry.path);

/** Selector semantics: a factory overlaps a target when the target matches `prefix + '-'`. */
export const overlaps = (origin: Entry, target: Entry): boolean => {
  if (origin.type !== 'factory' || target.type === 'bare') return false;
  const candidate = target.type === 'static' ? target.value! : target.prefix! + '-';
  return candidate.startsWith(origin.prefix! + '-');
};

/** v1 composite key codec — shared by emission and sample validation. */
export const KEY_CODEC_V1 = 'v1';

export function encodeKeyV1(parts: readonly Key[], types: KeyCodec): string {
  if (parts.length !== types.length) throw new TypeError('Invalid test ID key arity');
  const segments = types.map((type, index) => {
    const part = parts[index];
    if (typeof part !== type || (typeof part === 'number' && !Number.isFinite(part))) {
      throw new TypeError('Invalid test ID key segment');
    }
    const value = Object.is(part, -0) ? '-0' : String(part);
    return type[0] + value.length + ':' + value;
  });
  return KEY_CODEC_V1 + segments.join('');
}

/** Source of the emitted runtime encoder (kept aligned with encodeKeyV1). */
export const KEY_ENCODER_SOURCE = `function encodeKeyV1(parts: readonly (string | number)[], types: readonly ('string' | 'number')[]): string {
  if (parts.length !== types.length) throw new TypeError('Invalid test ID key arity')
  return 'v1' + types.map((type, index) => {
    const part = parts[index]
    if (typeof part !== type || (typeof part === 'number' && !Number.isFinite(part))) {
      throw new TypeError('Invalid test ID key segment')
    }
    const value = Object.is(part, -0) ? '-0' : String(part)
    return type[0] + value.length + ':' + value
  }).join('')
}`;
