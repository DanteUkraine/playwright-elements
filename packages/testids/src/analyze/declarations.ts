/**
 * Declaration analyzer (node-only).
 *
 * Collects `defineTestId` / `defineTestIdScope` declarations from the project
 * sources using the TypeScript AST + checker. No application code is
 * executed. Recognizes real named, aliased and namespace imports (and limited
 * re-export chains via aliased symbols) from the testids modules; a local
 * function that shadows the helper name is NOT a declaration.
 *
 * Options accept only a limited static grammar: string literals, finite
 * numbers, arrays, literal objects, parentheses, and `as const` / `satisfies`
 * wrappers after unwrapping. Everything else gets a coordinate diagnostic
 * with a hint to move the value into a literal declaration.
 */

import { relative, resolve } from 'node:path';
import { legacyTestIdPathToValue } from './legacy-value';
import type { Ts } from '../cli/tsload';
import type { Diagnostic } from '../cli/diagnostics';
import { makeHelperResolver, unwrapped } from '../cli/resolve';
import {
  RESERVED_SEGMENTS,
  isIdentifierSegment,
  splitPath,
  type Alias,
  type Entry,
  type EntryType,
  type Key,
  type KeyCodec,
  type Scope,
} from './model';

export interface Analysis {
  readonly entries: Entry[];
  readonly scopes: Scope[];
  readonly diagnostics: Diagnostic[];
}

type Node = import('typescript').Node;
type Expression = import('typescript').Expression;
type CallExpression = import('typescript').CallExpression;
type SourceFile = import('typescript').SourceFile;

const own = (value: object, key: string): boolean => Object.prototype.hasOwnProperty.call(value, key);

/**
 * @param seen shared across the subprojects of one monorepo: a declarations
 * file included by several referenced projects is analyzed in each project's
 * own resolution context (its `paths` may resolve the helper import
 * differently), but one declaration site must yield one entry — keyed by
 * `file:start`, so two independent declarations of the same ID still collide
 * in `validate`.
 */
export function analyzeProject(
  ts: Ts,
  program: import('typescript').Program,
  root: string,
  files: readonly string[],
  seen?: Set<string>,
): Analysis {
  const checker = program.getTypeChecker();
  const resolveHelper = makeHelperResolver(ts, checker);
  const unwrap = (node: Expression): Expression => unwrapped(ts, node);
  const wanted = new Set(files.map((f) => resolve(f)));
  const entries: Entry[] = [];
  const scopes: Scope[] = [];
  const diagnostics: Diagnostic[] = [];

  const location = (source: SourceFile, node: Node): string => {
    const pos = source.getLineAndCharacterOfPosition(node.getStart(source));
    return `${relative(root, source.fileName).split('\\').join('/')}:${pos.line + 1}:${pos.character + 1}`;
  };

  /** Evaluates a strictly literal expression; returns undefined + diagnostic otherwise. */
  const literal = (node: Expression, loc: string, what: string): unknown => {
    const n = unwrap(node);
    if (ts.isStringLiteralLike(n)) return n.text;
    if (ts.isNumericLiteral(n)) return Number(n.text);
    if (
      ts.isPrefixUnaryExpression(n) &&
      n.operator === ts.SyntaxKind.MinusToken &&
      ts.isNumericLiteral(n.operand)
    ) {
      return -Number(n.operand.text);
    }
    if (ts.isArrayLiteralExpression(n)) {
      const items: unknown[] = [];
      for (const element of n.elements) {
        if (ts.isSpreadElement(element)) {
          diagnostics.push({ code: 'DECLARATION_GRAMMAR', location: loc, message: `${what}: spreads are not allowed; use a literal array` });
          return undefined;
        }
        const value = literal(element, loc, what);
        if (value === undefined) return undefined;
        items.push(value);
      }
      return items;
    }
    if (ts.isObjectLiteralExpression(n)) {
      const result: Record<string, unknown> = {};
      const seen = new Map<string, string>();
      for (const prop of n.properties) {
        if (!ts.isPropertyAssignment(prop) || ts.isComputedPropertyName(prop.name)) {
          diagnostics.push({ code: 'DECLARATION_GRAMMAR', location: loc, message: `${what}: computed properties and spreads are not allowed; use literal keys and values` });
          return undefined;
        }
        const key = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) || ts.isNumericLiteral(prop.name)
          ? prop.name.text
          : undefined;
        if (key === undefined) {
          diagnostics.push({ code: 'DECLARATION_GRAMMAR', location: loc, message: `${what}: unsupported property name` });
          return undefined;
        }
        const propLoc = location(node.getSourceFile(), prop);
        const previous = seen.get(key);
        if (previous !== undefined) {
          diagnostics.push({ code: 'DUPLICATE_OPTION', location: propLoc, message: `${what}: duplicate option "${key}"`, related: previous });
          return undefined;
        }
        seen.set(key, propLoc);
        const value = literal(prop.initializer, propLoc, `${what}.${key}`);
        if (value === undefined) return undefined;
        result[key] = value;
      }
      return result;
    }
    if (n.kind === ts.SyntaxKind.NullKeyword || n.kind === ts.SyntaxKind.TrueKeyword || n.kind === ts.SyntaxKind.FalseKeyword) {
      return n.kind === ts.SyntaxKind.NullKeyword ? null : n.kind === ts.SyntaxKind.TrueKeyword ? true : false;
    }
    diagnostics.push({
      code: 'DECLARATION_GRAMMAR',
      location: loc,
      message: `${what}: only string literals, finite numbers, arrays, literal objects, parentheses and as const/satisfies wrappers are allowed; move computed values into a literal declaration`,
    });
    return undefined;
  };

  const stringOption = (obj: Record<string, unknown>, key: string, loc: string): string | undefined => {
    if (!own(obj, key)) return undefined;
    const value = obj[key];
    if (typeof value !== 'string' || !value.trim()) {
      diagnostics.push({ code: 'DECLARATION_TYPE', location: loc, message: `option "${key}" must be a non-empty string` });
      return undefined;
    }
    return value;
  };

  const analyzeTestId = (call: CallExpression, loc: string): void => {
    const pathNode = call.arguments[0] && unwrap(call.arguments[0]);
    if (!pathNode || !ts.isStringLiteralLike(pathNode)) {
      diagnostics.push({ code: 'DECLARATION_PATH', location: loc, message: 'defineTestId() path must be a string literal, e.g. defineTestId(\'weather.retry\')' });
      return;
    }
    const path = splitPath(pathNode.text);
    if (!path || path.some((s) => RESERVED_SEGMENTS.has(s)) || !path.every(isIdentifierSegment)) {
      diagnostics.push({ code: 'DECLARATION_PATH', location: loc, message: `invalid path segments in "${pathNode.text}" (use 1–64 TypeScript identifier segments; __proto__/constructor/prototype are forbidden)` });
      return;
    }
    let options: Record<string, unknown> = {};
    const optionsNode = call.arguments[1] && unwrap(call.arguments[1]);
    if (optionsNode) {
      if (!ts.isObjectLiteralExpression(optionsNode)) {
        diagnostics.push({ code: 'DECLARATION_GRAMMAR', location: loc, message: 'defineTestId() options must be a literal object' });
        return;
      }
      const parsed = literal(optionsNode, loc, 'options');
      if (parsed === undefined || typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return;
      options = parsed as Record<string, unknown>;
    }
    if (call.arguments.length > 2) {
      diagnostics.push({ code: 'DECLARATION_GRAMMAR', location: loc, message: 'defineTestId() takes at most two arguments' });
      return;
    }
    const typeValue = options.type;
    let type: EntryType = 'static';
    if (typeValue !== undefined) {
      if (typeValue === 'static' || typeValue === 'factory' || typeValue === 'bare') type = typeValue;
      else {
        diagnostics.push({ code: 'DECLARATION_TYPE', location: loc, message: `option "type" must be 'static', 'factory' or 'bare'` });
        return;
      }
    }
    const allowed = new Set<string>(['type', 'kind', 'kindMode', 'sharedKind', 'note', 'keySamples', 'keyCodec']);
    if (type === 'static') allowed.add('value');
    if (type === 'factory') { allowed.add('prefix'); allowed.add('aliases'); }
    if (type === 'factory' || type === 'bare') allowed.add('keySamples');
    const extra = Object.keys(options).filter((key) => !allowed.has(key));
    if (extra.length) {
      diagnostics.push({ code: 'UNKNOWN_OPTION', location: loc, message: `unknown option(s) for a ${type} declaration: ${extra.join(', ')}` });
      return;
    }
    if (own(options, 'kind') && own(options, 'kindMode')) {
      diagnostics.push({ code: 'DECLARATION_TYPE', location: loc, message: 'options "kind" and "kindMode" are mutually exclusive' });
      return;
    }
    const kind = stringOption(options, 'kind', loc);
    const note = stringOption(options, 'note', loc);
    const kindMode = options.kindMode === 'generic' ? 'generic' as const : options.kindMode !== undefined ? (diagnostics.push({ code: 'DECLARATION_TYPE', location: loc, message: 'option "kindMode" must be \'generic\'' }), undefined) : undefined;
    const sharedKind = options.sharedKind === true ? true as const : options.sharedKind !== undefined ? (diagnostics.push({ code: 'DECLARATION_TYPE', location: loc, message: 'option "sharedKind" must be true when present' }), undefined) : undefined;
    // The DOM value / prefix defaults to the deterministic kebab-case of the path.
    const derived = legacyTestIdPathToValue(pathNode.text);
    let value: string | undefined;
    let prefix: string | undefined;
    if (type === 'static') {
      value = own(options, 'value') ? stringOption(options, 'value', loc) : derived;
      if (value === undefined) return;
    }
    if (type === 'factory') {
      prefix = own(options, 'prefix') ? stringOption(options, 'prefix', loc) : derived;
      if (prefix === undefined) return;
      if (prefix.endsWith('-')) {
        diagnostics.push({ code: 'DECLARATION_TYPE', location: loc, message: 'a factory prefix cannot end in a hyphen' });
        return;
      }
    }
    let aliases: Alias[] | undefined;
    if (own(options, 'aliases')) {
      if (type !== 'factory' || !Array.isArray(options.aliases)) {
        diagnostics.push({ code: 'DECLARATION_TYPE', location: loc, message: 'option "aliases" requires a factory and an array of { target, reason }' });
        return;
      }
      aliases = [];
      for (const item of options.aliases) {
        if (typeof item !== 'object' || item === null || Array.isArray(item)) {
          diagnostics.push({ code: 'DECLARATION_TYPE', location: loc, message: 'each alias must be a literal { target, reason } object' });
          return;
        }
        const record = item as Record<string, unknown>;
        const target = record.target;
        const reason = record.reason;
        const targetPath = typeof target === 'string' ? splitPath(target) : undefined;
        if (!targetPath || typeof reason !== 'string' || !reason.trim()) {
          diagnostics.push({ code: 'DECLARATION_TYPE', location: loc, message: 'each alias needs a dot-path "target" string and a non-empty "reason"' });
          return;
        }
        aliases.push({ target: targetPath, reason });
      }
    }
    let keySamples: (Key | readonly Key[])[] | undefined;
    if (own(options, 'keySamples')) {
      if (!Array.isArray(options.keySamples)) {
        diagnostics.push({ code: 'DECLARATION_TYPE', location: loc, message: 'option "keySamples" must be an array' });
        return;
      }
      keySamples = [];
      for (const sample of options.keySamples) {
        if (typeof sample === 'string' || typeof sample === 'number') keySamples.push(sample);
        else if (Array.isArray(sample) && sample.every((p) => typeof p === 'string' || typeof p === 'number')) keySamples.push(sample as Key[]);
        else {
          diagnostics.push({ code: 'DECLARATION_TYPE', location: loc, message: 'keySamples entries must be string, number, or a tuple of them' });
          return;
        }
      }
    }
    let keyCodec: KeyCodec | undefined;
    if (own(options, 'keyCodec')) {
      if (type !== 'factory' || !Array.isArray(options.keyCodec) || !options.keyCodec.length ||
          !options.keyCodec.every((p) => p === 'string' || p === 'number')) {
        diagnostics.push({ code: 'DECLARATION_TYPE', location: loc, message: 'option "keyCodec" requires a factory and a non-empty tuple of \'string\' | \'number\'' });
        return;
      }
      keyCodec = options.keyCodec as KeyCodec;
    }
    // A composite sample can only be serialized through a codec. Without one the
    // check used to reach the encoder and surface an internal TypeError, so a
    // typo in a declaration read as a library crash instead of a fix.
    if (keySamples) {
      const composite = keySamples.filter((sample): sample is readonly Key[] => Array.isArray(sample));
      if (composite.length && !keyCodec) {
        diagnostics.push({ code: 'DECLARATION_TYPE', location: loc, message: 'a tuple key sample needs option "keyCodec" to be serialized' });
        return;
      }
      if (keyCodec && composite.some((sample) => sample.length !== keyCodec.length)) {
        diagnostics.push({
          code: 'DECLARATION_TYPE',
          location: loc,
          message: `each tuple key sample must have ${keyCodec.length} part(s) to match "keyCodec"`,
        });
        return;
      }
    }
    entries.push({
      path, type, location: loc,
      ...(kind !== undefined && { kind }),
      ...(kindMode !== undefined && { kindMode }),
      ...(sharedKind !== undefined && { sharedKind }),
      ...(note !== undefined && { note }),
      ...(value !== undefined && { value }),
      ...(prefix !== undefined && { prefix }),
      ...(aliases !== undefined && { aliases }),
      ...(keySamples !== undefined && { keySamples }),
      ...(keyCodec !== undefined && { keyCodec }),
    });
  };

  const analyzeScope = (call: CallExpression, loc: string): void => {
    const optionsNode = call.arguments[0] && unwrap(call.arguments[0]);
    if (!optionsNode || !ts.isObjectLiteralExpression(optionsNode)) {
      diagnostics.push({ code: 'DECLARATION_GRAMMAR', location: loc, message: 'defineTestIdScope() takes one literal object: { name, parent, target, parentMode?, mode? }' });
      return;
    }
    const parsed = literal(optionsNode, loc, 'scope');
    if (parsed === undefined || typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return;
    const options = parsed as Record<string, unknown>;
    const name = options.name;
    const parentRaw = options.parent;
    const targetRaw = options.target;
    const toPath = (value: unknown): string[] | undefined => {
      if (typeof value === 'string') return splitPath(value);
      if (Array.isArray(value) && value.every((p) => typeof p === 'string') && value.every(isIdentifierSegment)) return value as string[];
      return undefined;
    };
    const parent = toPath(parentRaw);
    const target = toPath(targetRaw);
    const mode = options.mode ?? 'exact';
    const parentMode = options.parentMode ?? 'exact';
    if (typeof name !== 'string' || !isIdentifierSegment(name) || !parent || !target ||
        (mode !== 'exact' && mode !== 'family') || (parentMode !== 'exact' && parentMode !== 'family')) {
      diagnostics.push({ code: 'DECLARATION_SCOPE', location: loc, message: 'scope needs a valid "name", dot-path "parent" and "target", and modes in { exact, family }' });
      return;
    }
    scopes.push({ name, parent, target, parentMode, mode, location: loc });
  };

  for (const source of program.getSourceFiles()) {
    const file = resolve(source.fileName);
    if (!wanted.has(file) || source.isDeclarationFile) continue;
    const visit = (node: Node): void => {
      // Declarations live at any call site of the package helper: top-level
      // const, const inside a component body, shared *.testids.ts, or inline
      // in a supported JSX form.
      if (ts.isCallExpression(node) && !node.questionDotToken) {
        const helper = resolveHelper(node.expression);
        if (helper === 'defineTestId' || helper === 'defineTestIdScope') {
          if (seen) {
            const key = `${resolve(source.fileName)}:${node.getStart(source)}`;
            if (seen.has(key)) {
              ts.forEachChild(node, visit);
              return;
            }
            seen.add(key);
          }
          const loc = location(source, node);
          if (helper === 'defineTestId') analyzeTestId(node, loc);
          else analyzeScope(node, loc);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }

  return { entries, scopes, diagnostics };
}
