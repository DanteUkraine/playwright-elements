/**
 * Registry Scope Declarations (browser-safe, zero-dependency)
 *
 * `defineTestIdScope` is a static marker declaration: it describes a scoped
 * selector relationship (`parent` -> `target`) next to the code that owns it.
 * At runtime it returns an opaque descriptor; the `generate-registry` CLI reads
 * these declarations statically (TypeScript AST) and emits typed
 * `selectorScopes` functions into the generated registry module.
 *
 * This module is safe to import in the browser: it loads no Node.js API,
 * no TypeScript, and no bundler code.
 *
 * @packageDocumentation
 */

/** Selection mode for one side of a scope. */
export type TestIdScopeMode = 'exact' | 'family';

/** Path to a registry entry: dot-separated string or segment array. */
export type TestIdScopePath = string | readonly string[];

/** Input shape accepted by `defineTestIdScope`. */
export interface TestIdScopeInput {
  /** Unique scope name, e.g. `weatherHeroLocation`. */
  readonly name: string;
  /** Parent registry path, e.g. `'weather.hero'`. */
  readonly parent: TestIdScopePath;
  /** Target registry path, e.g. `'weather.locationName'`. */
  readonly target: TestIdScopePath;
  /** How the parent is selected. Defaults to `'exact'`. */
  readonly parentMode?: TestIdScopeMode;
  /** How the target is selected. Defaults to `'exact'`. */
  readonly mode?: TestIdScopeMode;
}

/**
 * Opaque runtime marker for a scope declaration. The CLI turns it into a
 * generated `selectorScopes.<name>({ parentKey?, targetKey? })` function that
 * returns `{ parent, target }` CSS selector strings.
 */
export interface TestIdScope {
  readonly __testIdScopeBrand: 'pe/testids/scope';
  readonly name: string;
  readonly parent: readonly string[];
  readonly target: readonly string[];
  readonly parentMode: TestIdScopeMode;
  readonly mode: TestIdScopeMode;
}

const splitPath = (path: TestIdScopePath): readonly string[] =>
  typeof path === 'string' ? path.split('.').filter(Boolean) : path;

/**
 * Declares a scoped selector relationship between two test IDs.
 *
 * @example
 * ```typescript
 * import { defineTestIdScope } from '@playwright-elements/testids/registry';
 *
 * export const weatherHeroLocation = defineTestIdScope({
 *   name: 'weatherHeroLocation',
 *   parent: 'weather.hero',
 *   target: 'weather.locationName',
 * });
 * // generate-registry emits:
 * // selectorScopes.weatherHeroLocation({ parentKey: 'w1' })
 * //   -> { parent: '[data-testid="weather-hero-w1"]', target: '[data-testid="weather-location-name"]' }
 * ```
 */
export const defineTestIdScope = (input: TestIdScopeInput): TestIdScope => ({
  __testIdScopeBrand: 'pe/testids/scope',
  name: input.name,
  parent: splitPath(input.parent),
  target: splitPath(input.target),
  parentMode: input.parentMode ?? 'exact',
  mode: input.mode ?? 'exact',
});

/** Type guard for scope markers. */
export const isTestIdScope = (v: unknown): v is TestIdScope =>
  typeof v === 'object' && v !== null &&
  (v as { __testIdScopeBrand?: unknown }).__testIdScopeBrand === 'pe/testids/scope';
