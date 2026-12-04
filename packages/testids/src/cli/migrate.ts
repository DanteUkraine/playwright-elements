/**
 * `migrate --from <registry.ts>` (node-only, read-only).
 *
 * Reads a legacy handwritten registry (`export const ids = { ... } as const`)
 * through the AST — without executing it — and prints normalized declaration
 * records on stdout, suitable for re-generation from `defineTestId` sources.
 * Recognizes literal `sid` (including multi-argument join), `factory` with
 * `aliasPrefixes`, `bareFactory`, local `ns<K>()`, and `unsafeId` with a
 * string literal (kept as a documented externally-owned value). Explicit
 * generics map to `kind` (literal) / `kindMode: 'generic'` (`<string>`) /
 * `kind: 'string'`; repeated kinds get `sharedKind`. Relevant comments are
 * preserved as `note`.
 *
 * Unsupported computations, spreads, imported runtime constants and syntax
 * errors produce diagnostics; an incomplete result is marked `incomplete`
 * and exits 2. The source file is never modified.
 */

import { realpathSync } from 'node:fs';
import { relative } from 'node:path';
import type { Ts } from './tsload';
import { Failure, type Diagnostic } from './diagnostics';
import { DECLARATION_MODULES, isIdentifierSegment, kindOf, overlaps, pathKey, type Alias, type Entry } from './model';
import { validate } from './validate';

export interface MigrateOutcome {
  readonly result: { entries: unknown[]; incomplete?: true };
  readonly issues: Diagnostic[];
}

type Node = import('typescript').Node;
type Expression = import('typescript').Expression;
type MutableEntry = { -readonly [K in keyof Entry]: Entry[K] };

export function migrate(ts: Ts, root: string, file: string): MigrateOutcome {
  const actual = realpathSync(file);
  const name = relative(root, actual).split('\\').join('/');
  const program = ts.createProgram({ rootNames: [actual], options: { noLib: true, noResolve: true } as never });
  const source = program.getSourceFile(actual);
  if (!source) throw new Failure([{ code: 'MIGRATE_UNSUPPORTED', location: name, message: 'Expected a TypeScript source file' }]);
  const syntaxErrors = program.getSyntacticDiagnostics(source);
  if (syntaxErrors.length) {
    throw new Failure(
      syntaxErrors.map((error): Diagnostic => {
        const pos = source.getLineAndCharacterOfPosition(error.start ?? 0);
        return {
          code: 'MIGRATE_SYNTAX',
          location: `${name}:${pos.line + 1}:${pos.character + 1}`,
          message: ts.flattenDiagnosticMessageText(error.messageText, '\n'),
        };
      }),
      2,
    );
  }

  const location = (node: Node): string => {
    const pos = source.getLineAndCharacterOfPosition(node.getStart(source));
    return `${name}:${pos.line + 1}:${pos.character + 1}`;
  };
  const unwrapped = (node: Expression): Expression => {
    while (ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isParenthesizedExpression(node)) node = node.expression;
    return node;
  };
  const literal = (node: Expression): string | number | undefined => {
    const n = unwrapped(node);
    if (ts.isStringLiteralLike(n)) return n.text;
    if (ts.isNumericLiteral(n)) return Number(n.text);
    if (ts.isPrefixUnaryExpression(n) && n.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(n.operand)) return -Number(n.operand.text);
    return undefined;
  };

  // Syntactic import map: local name -> exported name (named imports), plus
  // namespace imports whose members are accessed as `ns.helper`.
  const api = new Map<string, string>();
  const namespaces = new Set<string>();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    if (!DECLARATION_MODULES.has(statement.moduleSpecifier.text)) continue;
    if (statement.importClause?.isTypeOnly) continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) {
      for (const spec of bindings.elements) {
        if (!spec.isTypeOnly) api.set(spec.name.text, (spec.propertyName ?? spec.name).text);
      }
    } else if (bindings && ts.isNamespaceImport(bindings)) {
      namespaces.add(bindings.name.text);
    }
  }
  const builderOf = (expression: Expression): string | undefined => {
    if (ts.isIdentifier(expression)) return api.get(expression.text);
    if (ts.isPropertyAccessExpression(expression) && !expression.questionDotToken && ts.isIdentifier(expression.expression) && namespaces.has(expression.expression.text)) {
      return expression.name.text;
    }
    return undefined;
  };

  const explicitKind = (call: import('typescript').CallExpression): { kind?: string; kindMode?: 'generic' } | undefined => {
    const args = call.typeArguments ?? [];
    if (args.length === 0) return {};
    if (args.length === 1 && args[0].kind === ts.SyntaxKind.StringKeyword) return { kindMode: 'generic' };
    if (args.length === 1 && ts.isLiteralTypeNode(args[0]) && ts.isStringLiteral(args[0].literal)) {
      return { kind: args[0].literal.text };
    }
    return undefined;
  };

  const exported = (statement: import('typescript').VariableStatement): boolean =>
    statement.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false;

  const declarations = source.statements.filter(ts.isVariableStatement);
  const rootStatement = declarations
    .filter(exported)
    .flatMap((s) => [...s.declarationList.declarations])
    .find((d) => ts.isIdentifier(d.name) && d.name.text === 'ids');
  const rootObject = rootStatement?.initializer && unwrapped(rootStatement.initializer);
  if (!rootObject || !ts.isObjectLiteralExpression(rootObject)) {
    throw new Failure([{ code: 'MIGRATE_UNSUPPORTED', location: name, message: 'Expected an exported `ids` object literal' }], 2);
  }

  // Local namespaces: const label = ns<'weather.label'>()
  const localNamespaces = new Map<string, { kind?: string; kindMode?: 'generic' }>();
  for (const declaration of declarations.flatMap((s) => [...s.declarationList.declarations])) {
    const value = declaration.initializer && unwrapped(declaration.initializer);
    if (ts.isIdentifier(declaration.name) && value && ts.isCallExpression(value) && api.get(value.expression.getText(source)) === 'ns' && value.arguments.length === 0) {
      const kind = explicitKind(value);
      if (kind) localNamespaces.set(declaration.name.text, kind);
    }
  }

  const entries: MutableEntry[] = [];
  // Keyed by dot path, not by object identity: the entry is finalized (note
  // attached) after the alias list is recorded, so an object key would be stale.
  const pendingAliases = new Map<string, string[]>();
  const issues: Diagnostic[] = [];
  const unsupported = (node: Node, message: string): void => {
    issues.push({ code: 'MIGRATE_UNSUPPORTED', location: location(node), message });
  };
  // The PUBLIC builder's rules, not a local join: `sid(0, 'name')` is '0-name'
  // at runtime, empty parts drop, and an empty/blank first part throws there.
  const sidValue = (parts: readonly (string | number)[]): string | undefined => {
    const head = parts[0];
    if (head === '' || head === null || head === undefined || (typeof head === 'string' && !head.trim())) return undefined;
    if (!parts.some((part) => part !== '' && part !== null && part !== undefined)) return undefined;
    return parts.filter((part) => part !== '' && part !== null && part !== undefined).map(String).join('-');
  };

  const collect = (branch: import('typescript').ObjectLiteralExpression, parent: string[]): void => {
    for (const prop of branch.properties) {
      if (!ts.isPropertyAssignment(prop) || (!ts.isIdentifier(prop.name) && !ts.isStringLiteral(prop.name)) || !isIdentifierSegment(prop.name.text)) {
        unsupported(prop, 'Use a literal property name and an explicit initializer');
        continue;
      }
      const path = [...parent, prop.name.text];
      const loc = location(prop);
      const value = unwrapped(prop.initializer);
      if (ts.isObjectLiteralExpression(value)) {
        collect(value, path);
        continue;
      }
      if (!ts.isCallExpression(value) || value.questionDotToken) {
        unsupported(prop, 'Expected a supported builder call (sid, factory, bareFactory, ns, unsafeId)');
        continue;
      }
      const builder = builderOf(value.expression);
      const namespace = ts.isIdentifier(value.expression) ? localNamespaces.get(value.expression.text) : undefined;
      const kind = namespace ?? explicitKind(value);
      let entry: MutableEntry | undefined;
      if (kind && (builder === 'sid' || builder === 'unsafeId' || namespace)) {
        const parts = value.arguments.map(literal);
        if (parts.length && parts.every((p): p is string | number => p !== undefined) && (builder !== 'unsafeId' || (parts.length === 1 && typeof parts[0] === 'string'))) {
          // `sid`/`ns` drop empty parts and require a non-empty first part, so a
          // literal registry must resolve to exactly the value the runtime makes.
          const resolved = builder === 'unsafeId' ? (parts[0] as string) : sidValue(parts);
          if (resolved !== undefined) {
            entry = { path, location: loc, type: 'static', value: resolved, ...kind };
            if (builder === 'unsafeId') entry = { ...entry, note: 'Migrated from unsafeId; value is owned outside this registry.' };
          }
        }
      } else if (kind && builder === 'factory') {
        const [arg, options] = value.arguments;
        const prefix = arg && literal(arg);
        if (typeof prefix === 'string' && value.arguments.length <= 2) {
          entry = { path, location: loc, type: 'factory', prefix, ...kind };
          if (options) {
            const prop = ts.isObjectLiteralExpression(options) && options.properties.length === 1 ? options.properties[0] : undefined;
            if (!prop || !ts.isPropertyAssignment(prop) || prop.name.getText(source).replace(/['"]/g, '') !== 'aliasPrefixes' || !ts.isArrayLiteralExpression(prop.initializer)) {
              entry = undefined;
            } else {
              const aliases = prop.initializer.elements.map(literal);
              if (aliases.every((a): a is string => typeof a === 'string')) pendingAliases.set(pathKey(path), aliases);
              else entry = undefined;
            }
          }
        }
      } else if (kind && builder === 'bareFactory' && value.arguments.length === 0) {
        entry = { path, location: loc, type: 'bare', ...kind };
      }
      if (!entry) {
        unsupported(prop, 'Unsupported builder arguments, kind, or alias expression');
        continue;
      }
      const comments = ts.getLeadingCommentRanges(source.text, prop.pos) ?? [];
      const notes = comments.map((range) => source.text.slice(range.pos, range.end).replace(/^\/\/ ?/gm, '').trim()).filter(Boolean);
      if (notes.length) entry.note = [entry.note, ...notes].filter(Boolean).join('\n');
      // The migration result must be re-generable: generate rejects a factory
      // prefix that is empty or ends in a hyphen and an empty static value, so a
      // legacy registry carrying one is diagnosed here (incomplete, exit 2)
      // instead of producing a module the next `generate` refuses.
      // generate's string options require a non-empty string AFTER trimming, so a
      // whitespace-only prefix/value is rejected there too: the migration must
      // not ship a clean exit 0 for a record the next generate refuses.
      if (entry.type === 'factory' && (!entry.prefix || !entry.prefix.trim() || entry.prefix.endsWith('-'))) {
        issues.push({
          code: 'MIGRATE_UNSUPPORTED',
          location: loc,
          message: `factory prefix ${JSON.stringify(entry.prefix)} would be rejected by generate (a factory prefix cannot be empty, whitespace-only, or end in a hyphen); fix the legacy registry first`,
        });
      }
      if (entry.type === 'static' && (!entry.value || !entry.value.trim())) {
        issues.push({
          code: 'MIGRATE_UNSUPPORTED',
          location: loc,
          message: `static value ${JSON.stringify(entry.value)} would be rejected by generate (a static value cannot be empty or whitespace-only); fix the legacy registry first`,
        });
      }
      entries.push(entry);
    }
  };
  collect(rootObject, []);

  // Resolve aliasPrefixes to directed aliases against real overlaps.
  for (const [path, aliases] of pendingAliases) {
    const entry = entries.find((candidate) => pathKey(candidate.path) === path);
    if (!entry) continue;
    const targets = new Map<string, Alias>();
    for (const alias of aliases) {
      const candidates = entries.filter((target) => target !== entry && (target.value ?? target.prefix) === alias && overlaps(entry, target));
      if (!candidates.length) {
        issues.push({ code: 'MIGRATE_ALIAS', location: entry.location, message: `Unresolved alias ${alias}` });
      }
      for (const target of candidates) {
        targets.set(pathKey(target.path), { target: target.path, reason: 'Preserved from aliasPrefixes in the previous registry.' });
      }
    }
    if (targets.size) entry.aliases = [...targets.values()];
  }

  // Repeated explicit kinds become a documented shared brand.
  const kindCounts = new Map<string, number>();
  for (const entry of entries) {
    const kind = kindOf(entry);
    if (kind !== undefined) kindCounts.set(kind, (kindCounts.get(kind) ?? 0) + 1);
  }
  for (const entry of entries) {
    const kind = kindOf(entry);
    if (kind !== undefined && (kindCounts.get(kind) ?? 0) > 1) entry.sharedKind = true;
  }

  // Validate the migrated shape with the same rules as generate.
  try {
    validate(entries, []);
  } catch (error) {
    if (error instanceof Failure) issues.push(...error.diagnostics);
    else throw error;
  }

  const strip = (entry: Entry): Record<string, unknown> => {
    const { location: _location, ...rest } = entry as Entry & { location: string };
    return rest as Record<string, unknown>;
  };
  const result: { entries: unknown[]; incomplete?: true } = { entries: entries.map(strip) };
  if (issues.length) result.incomplete = true;
  return { result, issues };
}
