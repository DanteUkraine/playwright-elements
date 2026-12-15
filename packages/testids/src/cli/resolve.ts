/**
 * Shared symbol resolution for the node-only tooling (CLI + Vite adapter).
 *
 * Resolves a callee expression to the exported testids helper name behind it
 * (named, aliased and namespace imports plus limited, depth-capped re-export
 * alias hops). A shadowed local binding resolves to its own declaration and
 * yields undefined — it is not a package helper.
 */

import { resolve } from 'node:path';
import type { Ts } from './tsload';
import { DECLARATION_MODULES } from '../analyze/model';

type Node = import('typescript').Node;
type Expression = import('typescript').Expression;
type Checker = import('typescript').TypeChecker;

const MAX_HOPS = 8;

// Files that belong to the testids packages themselves (their built .d.ts):
// via node_modules (consumer), via the monorepo realpath (packages/testids/lib),
// or via the full package re-export (playwright-elements/lib/testIds).
const OWN_LIB = resolve(__dirname, '..').replace(/\\/g, '/') + '/';
const PACKAGE_FILE_RE =
  /(?:^|\/)node_modules\/@playwright-elements\/testids\/|(?:^|\/)node_modules\/playwright-elements\/lib\/testIds?\//;

export const isPackageDeclarationFile = (file: string): boolean => {
  const normalized = file.replace(/\\/g, '/');
  return normalized.startsWith(OWN_LIB) || PACKAGE_FILE_RE.test(normalized);
};

export const unwrapped = (ts: Ts, node: Expression): Expression => {
  while (
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isParenthesizedExpression(node) ||
    ts.isNonNullExpression(node)
  ) {
    node = node.expression;
  }
  return node;
};

/** Import/export specifier info when the declaration re-exports from a module. */
export const moduleOfImportLike = (
  ts: Ts,
  decl: Node,
): { module: string; name?: string; namespace?: boolean } | undefined => {
  if (ts.isImportSpecifier(decl)) {
    const clause = decl.parent.parent;
    const owner = clause.parent;
    if (clause.isTypeOnly || decl.isTypeOnly || !ts.isImportDeclaration(owner) || !ts.isStringLiteral(owner.moduleSpecifier)) return undefined;
    return { module: owner.moduleSpecifier.text, name: (decl.propertyName ?? decl.name).text };
  }
  if (ts.isNamespaceImport(decl)) {
    const clause = decl.parent;
    const owner = clause.parent;
    if (clause.isTypeOnly || !ts.isImportDeclaration(owner) || !ts.isStringLiteral(owner.moduleSpecifier)) return undefined;
    return { module: owner.moduleSpecifier.text, namespace: true };
  }
  if (ts.isExportSpecifier(decl)) {
    const owner = decl.parent.parent;
    if (decl.isTypeOnly || !ts.isExportDeclaration(owner) || !owner.moduleSpecifier || !ts.isStringLiteral(owner.moduleSpecifier)) return undefined;
    return { module: owner.moduleSpecifier.text, name: (decl.propertyName ?? decl.name).text };
  }
  return undefined;
};

/**
 * Creates a resolver: expression -> exported testids helper name
 * ('defineTestId', 'defineTestIdScope', 'testIdProps', 'testIdValue', ...).
 */
export const makeHelperResolver = (ts: Ts, checker: Checker) => {
  return (node: Expression): string | undefined => {
    node = unwrapped(ts, node);
    let identifier: import('typescript').Identifier | undefined;
    let property: string | undefined;
    if (ts.isIdentifier(node)) {
      identifier = node;
    } else if (
      ts.isPropertyAccessExpression(node) &&
      !node.questionDotToken &&
      ts.isIdentifier(node.expression)
    ) {
      identifier = node.expression;
      property = node.name.text;
    } else {
      return undefined;
    }
    let symbol = checker.getSymbolAtLocation(identifier);
    if (!symbol) return undefined;
    const seen = new Set<unknown>();
    for (let hop = 0; hop < MAX_HOPS && symbol && !seen.has(symbol); hop++) {
      seen.add(symbol);
      for (const decl of symbol.declarations ?? []) {
        const info = moduleOfImportLike(ts, decl);
        if (info && DECLARATION_MODULES.has(info.module)) {
          return info.namespace ? property : info.name;
        }
        if (!ts.isImportSpecifier(decl) && !ts.isNamespaceImport(decl) && !ts.isExportSpecifier(decl)) {
          if (isPackageDeclarationFile(decl.getSourceFile().fileName)) {
            if (ts.isSourceFile(decl)) return property;
            if ((ts.isFunctionDeclaration(decl) || ts.isVariableDeclaration(decl)) && decl.name && ts.isIdentifier(decl.name)) {
              return decl.name.text;
            }
          }
        }
      }
      if (symbol.flags & ts.SymbolFlags.Alias) {
        try {
          symbol = checker.getAliasedSymbol(symbol);
        } catch {
          return undefined;
        }
      } else {
        break;
      }
    }
    return undefined;
  };
};
