/**
 * Shared types for the Rsbuild adapter (node-only).
 *
 * Typed structurally against Rsbuild's plugin API: importing `@rsbuild/core`
 * would make it a dependency, and the package declares none beyond TypeScript.
 */

import type { AdapterAnalysis } from '../vite/analysis';

/** The result of the whole-project analysis, shared between plugin hooks. */
export type RsbuildAnalysisResult = AdapterAnalysis;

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
  onBeforeBuild(fn: () => Promise<void> | void): void;
}

/** The Rsbuild plugin object shape. */
export interface RsbuildPlugin {
  readonly name: string;
  setup(api: RsbuildPluginApi): void;
}
