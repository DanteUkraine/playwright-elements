/**
 * The second declaration form: `stampId(...)` calls in TS/TSX (node-only).
 *
 * Macro mode rewrites `{...testIdProps('p')}`; code that is not JSX declares
 * the same path by calling `stampId('p')` (or `stampId('p', key)`) and handing
 * the value to `testIds.value`/`testIds.props`. The generator has to see both
 * forms or a project that uses the runtime lane cannot produce its module.
 *
 * The call must come from this package (`/stamp` or the root entry). Two
 * proofs are accepted, because a project can reach the helper two ways:
 *
 * - the checker: the callee's symbol resolves (through aliases and re-exports)
 *   to a declaration inside this package's `lib/`. A local barrel
 *   (`export { stampId } from '@playwright-elements/testids/stamp'`) resolves
 *   here, which is the case the textual scan silently missed;
 * - the import statement: a named import of a package entry, which is what
 *   `require`-shaped code and a namespace import (`t.stampId`) leave behind.
 *
 * A `stampId` that neither proof covers and that is not declared in the file is
 * `UNRESOLVED_STAMP_IMPORT`: the generator cannot see the path, so `check`
 * would stay green over a registry that is missing it. The path must be a
 * string literal obeying the path grammar, and a key must be a string-typed
 * expression. A leftover 1.x `defineTestId`/`defineTestIdScope` call is reported
 * as `LEGACY_DECLARATION` with its coordinates.
 */

import { validateStampPath } from '../stamp';
import { isOwnPackageFile } from '../vite/paths';
import type { Diagnostic } from './diagnostics';
import type { StampRecord } from './stamps';
import type { Ts } from './tsload';

/** Modules whose `stampId` export is the runtime declaration form. */
const STAMP_MODULES: ReadonlySet<string> = new Set(['@playwright-elements/testids', '@playwright-elements/testids/stamp']);

/** The call form the generator recognises. */
const STAMP_CALL = 'stampId';

/** The 1.x declaration helpers that must not survive in a 2.0 tree. */
const LEGACY_NAMES: ReadonlySet<string> = new Set(['defineTestId', 'defineTestIdScope']);

export interface StampCallResult {
  readonly stamps: StampRecord[];
  readonly diagnostics: Diagnostic[];
}

type Node = import('typescript').Node;
type SourceFile = import('typescript').SourceFile;
type TypeChecker = import('typescript').TypeChecker;

/** What the file imported from this package, by local name. */
interface Bindings {
  /** Local name → exported name, for named imports. */
  readonly named: ReadonlyMap<string, string>;
  /** Local names bound to `import * as x`. */
  readonly namespaces: ReadonlySet<string>;
}

const collectBindings = (ts: Ts, sourceFile: SourceFile): Bindings => {
  const named = new Map<string, string>();
  const namespaces = new Set<string>();
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    if (!STAMP_MODULES.has(statement.moduleSpecifier.text)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (!bindings) continue;
    if (ts.isNamespaceImport(bindings)) {
      namespaces.add(bindings.name.text);
    } else {
      for (const specifier of bindings.elements) {
        named.set(specifier.name.text, (specifier.propertyName ?? specifier.name).text);
      }
    }
  }
  return { named, namespaces };
};

/**
 * The exported name a callee is PROVED to name in this package, through the
 * checker. Follows one local alias hop (`const declare = stampId`) because a
 * call through an alias is still a declaration site the registry must contain.
 */
const provedByChecker = (
  ts: Ts,
  checker: TypeChecker,
  expression: Node,
  depth = 0,
): string | undefined => {
  if (depth > 2) return undefined;
  const target = ts.isIdentifier(expression)
    ? expression
    : ts.isPropertyAccessExpression(expression) && ts.isIdentifier(expression.name)
      ? expression.name
      : undefined;
  if (target === undefined) return undefined;
  let symbol: import('typescript').Symbol | undefined = checker.getSymbolAtLocation(target);
  if (symbol === undefined) return undefined;
  // A re-export chain is several aliases deep: `import` -> barrel export ->
  // another barrel -> the package. One hop stopped at the first barrel and the
  // call looked unprovable.
  while ((symbol.flags & ts.SymbolFlags.Alias) !== 0) symbol = checker.getAliasedSymbol(symbol);
  const declarations = symbol.getDeclarations() ?? [];
  if (declarations.some((declaration) => isOwnPackageFile(declaration.getSourceFile().fileName.replace(/\\/g, '/')))) {
    const name = symbol.getName();
    if (name !== 'default' && name !== '__export') return name;
  }
  const local = declarations.find((declaration) => ts.isVariableDeclaration(declaration));
  const initializer = local !== undefined && ts.isVariableDeclaration(local) ? local.initializer : undefined;
  return initializer === undefined ? undefined : provedByChecker(ts, checker, initializer, depth + 1);
};

export function analyzeStampCalls(
  ts: Ts,
  sourceFile: SourceFile,
  checker: TypeChecker,
  file: string,
): StampCallResult {
  const stamps: StampRecord[] = [];
  const diagnostics: Diagnostic[] = [];
  const bindings = collectBindings(ts, sourceFile);
  const at = (node: Node): string => {
    const pos = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
    return `${file}:${pos.line + 1}:${pos.character + 1}`;
  };

  /** True when the callee is spelled `stampId`, bare or through a namespace. */
  const namesStampCall = (tsx: Ts, expression: Node): boolean => {
    if (tsx.isIdentifier(expression)) return expression.text === STAMP_CALL;
    return tsx.isPropertyAccessExpression(expression) && expression.name.text === STAMP_CALL;
  };

  /** True when the file itself declares the callee: then it is the user's own. */
  const declaredLocally = (expression: Node): boolean => {
    const target = ts.isIdentifier(expression)
      ? expression
      : ts.isPropertyAccessExpression(expression) && ts.isIdentifier(expression.name)
        ? expression.name
        : undefined;
    if (target === undefined) return true;
    const symbol = checker.getSymbolAtLocation(target);
    const declarations = symbol?.getDeclarations() ?? [];
    return declarations.some(
      (declaration) => declaration.getSourceFile() === sourceFile && !ts.isImportSpecifier(declaration) && !ts.isImportClause(declaration),
    );
  };

  /** The exported name a call expression names, when it comes from this package. */
  const calledName = (call: import('typescript').CallExpression): string | undefined => {
    const expression = call.expression;
    // The checker first: it follows a barrel, a re-export chain and one alias
    // hop, none of which the import statement alone can prove.
    const proved = provedByChecker(ts, checker, expression);
    if (proved !== undefined) return proved;
    if (ts.isIdentifier(expression)) return bindings.named.get(expression.text);
    if (ts.isPropertyAccessExpression(expression) && ts.isIdentifier(expression.name) && ts.isIdentifier(expression.expression)) {
      if (bindings.namespaces.has(expression.expression.text)) return expression.name.text;
    }
    return undefined;
  };

  const visit = (node: Node): void => {
    if (ts.isCallExpression(node)) {
      const name = calledName(node);
      const expression = node.expression;
      const bare = ts.isIdentifier(expression) ? expression.text : undefined;
      if (name === 'stampId') {
        const args = node.arguments;
        if (args.length === 0) {
          diagnostics.push({ code: 'MACRO_NO_ARGUMENTS', location: at(node), message: 'stampId needs the ID path as its first argument' });
        } else if (args.length > 2) {
          diagnostics.push({ code: 'MACRO_TOO_MANY_ARGUMENTS', location: at(node), message: 'stampId takes the path and at most one key' });
        } else if (!ts.isStringLiteralLike(args[0])) {
          diagnostics.push({
            code: 'MACRO_PATH_NOT_LITERAL',
            location: at(node),
            message: 'stampId takes a string literal path: a computed path cannot be generated, and the generated module would disagree with the DOM',
          });
        } else {
          const path = args[0].text;
          const reason = validateStampPath(path);
          if (reason) {
            diagnostics.push({ code: 'MACRO_INVALID_PATH', location: at(node), message: `stamp path ${JSON.stringify(path)} ${reason}` });
          } else {
            const key = args[1];
            if (key !== undefined) {
              const type = checker.typeToString(checker.getTypeAtLocation(key));
              if (type !== 'string' && !/^["'].*["']$/.test(type)) {
                diagnostics.push({
                  code: 'MACRO_KEY_TYPE',
                  location: at(key),
                  message: `the key of ${JSON.stringify(path)} must be a string-typed binding, got ${type}`,
                });
              }
            }
            stamps.push({
              path,
              dynamic: key !== undefined,
              keyName: key !== undefined && ts.isIdentifier(key) ? key.text : undefined,
              location: at(node),
            });
          }
        }
      } else if (name === undefined && namesStampCall(ts, node.expression) && !declaredLocally(node.expression)) {
        diagnostics.push({
          code: 'UNRESOLVED_STAMP_IMPORT',
          location: at(node),
          message:
            'this call names stampId, but the generator cannot prove it is this package\'s helper: a path declared through an alias, a require or a re-export it cannot follow would be missing from the registry while `check` stayed green; import stampId from @playwright-elements/testids/stamp at this call site',
        });
      } else if (name !== undefined && LEGACY_NAMES.has(name)) {
        diagnostics.push({
          code: 'LEGACY_DECLARATION',
          location: at(node),
          message: `${name} is the 1.x declaration API; 2.0 reads stamps only. Replace it with a testIdProps spread or stampId('path'), then run generate-registry again`,
        });
      } else if (bare !== undefined && LEGACY_NAMES.has(bare) && !bindings.named.has(bare)) {
        // A local copy of the 1.x helper: still a declaration site to migrate.
        diagnostics.push({
          code: 'LEGACY_DECLARATION',
          location: at(node),
          message: `${bare} is the 1.x declaration API; 2.0 reads stamps only. Replace it with a testIdProps spread or stampId('path'), then run generate-registry again`,
        });
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return { stamps, diagnostics };
}
