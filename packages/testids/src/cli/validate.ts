/**
 * Registry validation (node-only). Runs after collection, before rendering.
 * Every conflict diagnostic carries the related declaration location.
 */

import { bareFactory, factory } from '../builder';
import { Failure, sortedDiagnostics as sortDiags, type Diagnostic } from './diagnostics';
import {
  compare,
  encodeKeyV1,
  kindOf,
  overlaps,
  pathKey,
  type Entry,
  type Key,
  type Scope,
} from './model';

export function validate(entries: readonly Entry[], scopes: readonly Scope[]): Map<string, Entry> {
  const paths = new Map<string, Entry>();
  const kinds = new Map<string, Entry>();
  const values = new Map<string, Entry>();
  const issues: Diagnostic[] = [];
  const issue = (code: string, entry: Entry, message: string, related?: Entry): void => {
    issues.push({ code, location: entry.location, message: `${pathKey(entry.path)}: ${message}`, related: related?.location });
  };

  for (const entry of entries) {
    const name = pathKey(entry.path);
    const previous = paths.get(name);
    if (previous) issue('DUPLICATE_PATH', entry, 'Duplicate declaration path', previous);
    else paths.set(name, entry);
    const kind = kindOf(entry);
    if (kind !== undefined) {
      const other = kinds.get(kind);
      if (other && !(entry.sharedKind && other.sharedKind)) {
        issue('DUPLICATE_KIND', entry, `Brand "${kind}" is already used without sharedKind on both entries`, other);
      } else if (!other) {
        kinds.set(kind, entry);
      }
    }
    if (entry.type === 'static') {
      const other = values.get(entry.value!);
      if (other) issue('DUPLICATE_VALUE', entry, `Static value "${entry.value}" is already used by another entry`, other);
      else values.set(entry.value!, entry);
    }
  }

  // Leaf/group: an ancestor path must not itself be an entry.
  for (const entry of entries) {
    for (let i = 1; i < entry.path.length; i++) {
      const parent = paths.get(pathKey(entry.path.slice(0, i)));
      if (parent) issue('LEAF_AND_GROUP', entry, 'An ancestor path is also declared as an ID', parent);
    }
  }

  // Aliases: directed, exact target, real overlap, no duplicates.
  const aliases = new Map<Entry, Set<Entry>>();
  for (const entry of entries) {
    const allowed = new Set<Entry>();
    for (const alias of entry.aliases ?? []) {
      const target = paths.get(pathKey(alias.target));
      if (!target || target === entry || !overlaps(entry, target) || allowed.has(target)) {
        issue('INVALID_ALIAS', entry, `Invalid or duplicate alias "${pathKey(alias.target)}" (needs an existing entry with a real prefix overlap)`, target);
      } else {
        allowed.add(target);
      }
    }
    aliases.set(entry, allowed);
  }

  // Prefix collisions follow actual selector semantics (`prefix + '-'`).
  const factories = entries.filter((entry) => entry.type === 'factory');
  const prefixIndex = new Map<string, Entry[]>();
  for (const entry of factories) {
    const key = entry.prefix! + '-';
    const group = prefixIndex.get(key) ?? [];
    group.push(entry);
    prefixIndex.set(key, group);
  }
  const scanPrefixes = (target: Entry, value: string): void => {
    for (let index = value.indexOf('-'); index !== -1; index = value.indexOf('-', index + 1)) {
      for (const origin of prefixIndex.get(value.slice(0, index + 1)) ?? []) {
        if (origin !== target && !aliases.get(origin)?.has(target)) {
          issue('PREFIX_COLLISION', origin, `Factory prefix also matches ${pathKey(target.path)} via "${value}"; declare a directed alias with a reason on both sides if intentional`, target);
        }
      }
    }
  };
  for (const target of entries) {
    const value = target.type === 'static' ? target.value! : target.type === 'factory' ? target.prefix! + '-' : '';
    scanPrefixes(target, value);
  }

  // Key samples: serialized values must not collide with static values or
  // other samples. `1` and `'1'` collide for a plain factory; `bareFactory()(0)` -> '0'.
  const samples = new Map<string, Entry>();
  for (const entry of entries) {
    if (entry.type === 'static') continue;
    for (const key of entry.keySamples ?? []) {
      // Built lazily: an entry without samples never constructs the builder, so
      // a degenerate prefix surfaces as a diagnostic, not as a thrown TypeError
      // escaping as an unanticipated I/O failure.
      const build = entry.type === 'bare' ? bareFactory() : factory(entry.prefix!);
      let value: string;
      try {
        value = build(Array.isArray(key) ? encodeKeyV1(key as Key[], entry.keyCodec!) : (key as Key));
      } catch (error) {
        issue('INVALID_KEY', entry, error instanceof Error ? error.message : String(error));
        continue;
      }
      const previous = values.get(value) ?? samples.get(value);
      if (previous) {
        issue('KEY_COLLISION', entry, `Key sample serializes to the already-used value "${value}"`, previous);
        continue;
      }
      samples.set(value, entry);
      // A declared sample is a value the factory really emits, so it must not
      // fall inside another factory's selector family either: `items-row-x`
      // matches `[data-testid^="items-row-"]` just like a static value would.
      scanPrefixes(entry, value);
    }
  }

  // Scopes: unique names, existing targets, family only for factories, no cycles.
  const scopeNames = new Set<string>();
  const connections = new Map<string, Scope[]>();
  for (const scope of scopes) {
    if (scopeNames.has(scope.name)) issues.push({ code: 'DUPLICATE_SCOPE', location: scope.location, message: `Duplicate scope name "${scope.name}"` });
    scopeNames.add(scope.name);
    for (const [key, mode] of [[scope.parent, scope.parentMode], [scope.target, scope.mode]] as const) {
      const entry = paths.get(pathKey(key));
      if (!entry || (mode === 'family' && entry.type !== 'factory')) {
        issues.push({ code: 'INVALID_SCOPE', location: scope.location, message: `"${pathKey(key)}" cannot be selected in ${mode} mode (missing entry, or family requires a factory)` });
      }
    }
    const name = pathKey(scope.parent);
    const group = connections.get(name) ?? [];
    group.push(scope);
    connections.set(name, group);
  }
  const inProgress = new Set<string>();
  const visited = new Set<string>();
  const walkCycle = (name: string): void => {
    inProgress.add(name);
    for (const scope of connections.get(name) ?? []) {
      const target = pathKey(scope.target);
      if (inProgress.has(target)) issues.push({ code: 'SCOPE_CYCLE', location: scope.location, message: `${name} -> ${target}` });
      else if (!visited.has(target)) walkCycle(target);
    }
    inProgress.delete(name);
    visited.add(name);
  };
  for (const name of connections.keys()) if (!visited.has(name)) walkCycle(name);

  if (issues.length) throw new Failure(sortDiags(issues));
  return paths;
}

/** Deterministic entry order: by dot-joined path (code-unit order, no locale). */
export const byPath = (a: Entry, b: Entry): number => compare(pathKey(a.path), pathKey(b.path));
