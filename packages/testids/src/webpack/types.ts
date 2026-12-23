/**
 * Shared types for the webpack adapter (node-only).
 *
 * Kept apart from `loader.ts` because a webpack loader uses `export =` for its
 * function, and TypeScript forbids an export assignment in a module that also
 * has other exported elements.
 */

import type { Ts } from '../cli/tsload';
import type { ProjectModule } from '../vite/project';
import type { WebpackTestIdsOptions } from './options';

/** The slice of webpack's loader context this adapter uses. */
export interface WebpackLoaderContext {
  readonly resourcePath: string;
  readonly mode?: 'development' | 'production' | 'none';
  readonly rootContext: string;
  getOptions(): WebpackTestIdsOptions & { readonly __analysis?: WebpackAnalysisResult };
  async(): (error: Error | null, content?: string, map?: unknown) => void;
}

/** The result of the whole-project analysis, cached on the options object. */
export interface WebpackAnalysisResult {
  readonly modules: Map<string, ProjectModule>;
  readonly ts: Ts;
  readonly root: string;
  readonly registry: string;
  readonly strip: boolean;
  readonly forwardEntries: readonly unknown[];
}
