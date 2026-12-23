/**
 * Shared types for the Rsbuild adapter (node-only).
 *
 * Typed structurally against Rsbuild's plugin API: importing `@rsbuild/core`
 * would make it a dependency, and the package declares none beyond TypeScript.
 */

import type { Ts } from '../cli/tsload';
import type { ProjectModule } from '../vite/project';

/** The result of the whole-project analysis, shared between plugin hooks. */
export interface RsbuildAnalysisResult {
  readonly modules: Map<string, ProjectModule>;
  readonly ts: Ts;
  readonly root: string;
  readonly registry: string;
  readonly strip: boolean;
  readonly forwardEntries: readonly unknown[];
}

/** The slice of Rsbuild's plugin API context this adapter reads. */
export interface RsbuildPluginContext {
  readonly action?: 'dev' | 'build';
  readonly rootPath?: string;
}

/** The slice of Rsbuild's transform API this adapter uses. */
export interface RsbuildTransformContext {
  readonly resourcePath?: string;
  readonly resource?: string;
}

/** The slice of Rsbuild's plugin API this adapter uses. */
export interface RsbuildPluginApi {
  readonly context: RsbuildPluginContext;
  transform(descriptor: {
    readonly test: RegExp;
    readonly enforce?: 'pre' | 'post';
    transform: (content: string, context: RsbuildTransformContext) => Promise<{ code: string; map?: unknown } | undefined>;
  }): void;
  modifyRspackConfig(fn: (config: RspackConfigLike) => RspackConfigLike | Promise<RspackConfigLike>): void;
  onBeforeBuild(fn: () => Promise<void> | void): void;
}

/** The slice of a Rspack config this adapter modifies. */
export interface RspackConfigLike {
  readonly module?: {
    rules?: unknown[];
  };
  readonly resolve?: {
    readonly alias?: Record<string, string>;
  };
  [key: string]: unknown;
}

/** The Rsbuild plugin object shape. */
export interface RsbuildPlugin {
  readonly name: string;
  setup(api: RsbuildPluginApi): void;
}
