import { resolve } from 'node:path';

/**
 * Canonical key for every file path the analysis and the hooks compare. Vite
 * hands module ids to `transform` in posix form while `config.root`, the entry
 * scan and the TypeScript resolver each produce paths that on Windows can
 * differ in separator style and drive-letter/segment case after a realpath, so
 * a `Map` key must not depend on that. Windows paths are case-insensitive, so
 * lowercasing there is lossless; POSIX keeps its case.
 */
export const pathKey = (...parts: string[]): string => {
  const normalized = resolve(...parts).replace(/\\/g, '/');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
};
