/**
 * Shared types for the Nuxt adapter (node-only).
 *
 * Typed structurally against Nuxt's module and hook shapes: importing
 * `@nuxt/kit` or `nuxt` would make them dependencies, and the package
 * declares none beyond TypeScript.
 */

/** The slice of Nuxt's config this adapter reads. */
export interface NuxtConfigLike {
  readonly dev?: boolean;
  readonly rootDir?: string;
  readonly srcDir?: string;
}

/** The slice of a Vite config this adapter extends. */
export interface ViteConfigLike {
  plugins?: unknown[];
}

/** The slice of a webpack config this adapter extends. */
export interface WebpackConfigLike {
  module?: { rules?: unknown[] };
}

/** The slice of Nuxt's hookable this adapter uses. */
export interface NuxtHooksLike {
  hook(name: 'vite:extendConfig', fn: (config: ViteConfigLike) => void): void;
  hook(name: 'webpack:config', fn: (configs: WebpackConfigLike[]) => void): void;
}

/** The slice of the Nuxt instance this adapter uses. */
export interface NuxtLike {
  readonly options: NuxtConfigLike;
  readonly hooks: NuxtHooksLike;
}

/**
 * The classic Nuxt module signature: a function Nuxt calls with the
 * module's inline options and the Nuxt instance. No `defineNuxtModule`
 * wrapper is needed — Nuxt 3 accepts a plain function.
 */
export type NuxtModule = (inlineOptions: Record<string, unknown>, nuxt: NuxtLike) => void | Promise<void>;
