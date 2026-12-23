/**
 * The transform cache the Next.js adapter hands to its loader (node-only).
 *
 * Next.js runs a loader in a pool of worker processes, and a whole-project
 * TypeScript program in each of them costs what the analysis costs, once per
 * worker. So the project is analysed once, where the config is evaluated, and
 * every module's rewritten text is written here; a loader only checks that the
 * text it was handed is the text that was analysed, and applies the result.
 */

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** One analysed module: its text's hash and what the lane makes of it. */
export interface CachedModule {
  readonly hash: string;
  /** The rewritten module, or absent when the lane leaves it unchanged. */
  readonly code?: string;
  readonly map?: unknown;
}

export interface TransformCache {
  readonly version: 1;
  /** The build that wrote it: the cache is never reused by another build. */
  readonly build: string;
  /** What the analysis depended on: the lane, the options and every project file. */
  readonly key: string;
  readonly files: Readonly<Record<string, CachedModule>>;
}

/** What the loader is told: the options of a module rule, or of the lane-flag rule. */
export type LoaderOptions =
  | {
      readonly kind: 'module';
      readonly strip: boolean;
      /** The transform cache the analysis wrote. */
      readonly cache: string;
      /** `pathKey` of the generated registry, which app code may not import. */
      readonly registry: string;
      /** The build names forwarding components: a module no tsconfig includes cannot resolve them. */
      readonly forwarding: boolean;
      /** `next dev` only: the file that holds the address of the process that re-analyses an edit. */
      readonly server?: string;
      /** This package's version: Turbopack keeps a loader's output between builds while its options are the same. */
      readonly version: string;
    }
  | { readonly kind: 'flag'; readonly strip: boolean; readonly version: string };

/** The address of the dev process that re-analyses an edited module. */
export interface DevServerAddress {
  readonly port: number;
  readonly token: string;
  /** How long a loader waits for an answer before it says the dev process is stuck. */
  readonly answerWithinMs: number;
}

/** The modules the adapter's rules read under their own names. */
export const MODULE_EXTENSIONS = ['tsx', 'ts', 'jsx', 'js', 'mts', 'cts', 'mjs', 'cjs'] as const;

export const hashText = (text: string): string => createHash('sha256').update(text).digest('hex');

/** Writes through a temporary file, so a reader never sees half a cache. */
export const writeJsonAtomic = (file: string, value: unknown, mode?: number): void => {
  mkdirSync(dirname(file), { recursive: true });
  const staging = `${file}.${process.pid}.tmp`;
  writeFileSync(staging, JSON.stringify(value), mode === undefined ? undefined : { mode });
  renameSync(staging, file);
};

export const readJson = <T>(file: string): T | undefined => {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T;
  } catch {
    return undefined;
  }
};

const loaded = new Map<string, { readonly stamp: string; readonly cache: TransformCache | undefined }>();

/**
 * The cache at `file`, read again only when the file on disk changed. The
 * writer replaces it by a rename, so its inode and change time are new each
 * time even where the size and the mtime are not.
 */
export const readTransformCache = (file: string): TransformCache | undefined => {
  let stamp = '';
  try {
    const stat = statSync(file, { bigint: true });
    stamp = `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch {
    return undefined;
  }
  const known = loaded.get(file);
  if (known && known.stamp === stamp) return known.cache;
  const cache = readJson<TransformCache>(file);
  loaded.set(file, { stamp, cache: cache?.version === 1 ? cache : undefined });
  return loaded.get(file)!.cache;
};
