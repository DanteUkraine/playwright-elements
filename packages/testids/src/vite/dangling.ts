/**
 * Post-transform verification: no removed name may survive in the output.
 *
 * The reference index decides what to remove, and this pass checks the result.
 * It is a net, not a proof: a shape the index does not model (an unhandled
 * re-export, a namespace read, a file the checker failed to resolve) must fail
 * the build with a diagnostic instead of shipping a bundle that throws
 * `ReferenceError` in production.
 */

import type { Ts } from '../cli/tsload';

type Node = import('typescript').Node;

export interface DanglingReference {
  readonly name: string;
  readonly line: number;
  readonly character: number;
}

export const danglingDiagnostic = (ref: DanglingReference): string =>
  `DANGLING_REFERENCE: "${ref.name}" is still used after its declaration was removed; the production bundle would throw`;

/**
 * Finds identifiers in `code` that reference a name in `removed`, appearing in a
 * position that is actually read. A name that is still declared somewhere in the
 * result is skipped: that is a different binding, not a dangling one.
 */
export const findDanglingReferences = (
  ts: Ts,
  removed: ReadonlySet<string>,
  file: string,
  code: string,
): DanglingReference[] => {
  if (removed.size === 0) return [];
  const kind = /x$/.test(file) ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const parsed = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, kind);

  const declared = new Set<string>();
  const collect = (node: Node): void => {
    if (
      ts.isVariableDeclaration(node) ||
      ts.isFunctionDeclaration(node) ||
      ts.isClassDeclaration(node) ||
      ts.isParameter(node) ||
      ts.isBindingElement(node) ||
      ts.isImportSpecifier(node) ||
      ts.isNamespaceImport(node) ||
      ts.isImportClause(node)
    ) {
      const name = (node as { name?: Node }).name;
      if (name && ts.isIdentifier(name)) declared.add(name.text);
    }
    ts.forEachChild(node, collect);
  };
  collect(parsed);

  const isNonReference = (node: import('typescript').Identifier): boolean => {
    const parent = node.parent;
    if (!parent) return true;
    if (ts.isPropertyAccessExpression(parent) && parent.name === node) return true;
    if (ts.isQualifiedName(parent) && parent.right === node) return true;
    if (ts.isPropertyAssignment(parent) && parent.name === node) return true;
    // A member name declares a shape, it does not read the binding: an interface
    // `{ panel: string }` or a class field `panel = 1` would otherwise be reported
    // as a dangling read and fail a build that is correct.
    if (
      (ts.isPropertyDeclaration(parent) ||
        ts.isMethodDeclaration(parent) ||
        ts.isPropertySignature(parent) ||
        ts.isMethodSignature(parent) ||
        ts.isGetAccessorDeclaration(parent) ||
        ts.isSetAccessorDeclaration(parent) ||
        ts.isEnumMember(parent)) &&
      parent.name === node
    ) {
      return true;
    }
    // A label is a name inside the statement, not a use of a binding.
    if ((ts.isLabeledStatement(parent) && parent.label === node) || (ts.isBreakOrContinueStatement(parent) && parent.label === node)) {
      return true;
    }
    // `{ panel }` is NOT a non-reference: it is a read (or, in `({ panel } = x)`,
    // a write) of the binding. Deleting the declaration leaves a live use behind,
    // which is how a stripped page ended up with `panel is not defined`.
    if (ts.isJsxAttribute(parent) && parent.name === node) return true;
    if (ts.isBindingElement(parent) && parent.propertyName === node) return true;
    // A re-export with a module specifier binds from that module, so its name is
    // not a read of the local binding that happens to spell the same: removing
    // `import { title } from './config'` used to condemn
    // `export { title } from './config'` and fail a correct library build. A
    // clause without a specifier does export the local binding, so a surviving
    // `export { title }` after the local declaration left is still a finding.
    if (ts.isExportSpecifier(parent) && (parent.name === node || parent.propertyName === node)) {
      const clause = parent.parent;
      const declaration = clause?.parent;
      return ts.isExportDeclaration(declaration) && declaration.moduleSpecifier !== undefined;
    }
    if (
      (ts.isVariableDeclaration(parent) || ts.isParameter(parent) || ts.isFunctionDeclaration(parent)) &&
      parent.name === node
    ) {
      return true;
    }
    return false;
  };

  const found: DanglingReference[] = [];
  const walk = (node: Node): void => {
    if (ts.isIdentifier(node) && removed.has(node.text) && !declared.has(node.text) && !isNonReference(node)) {
      const lc = parsed.getLineAndCharacterOfPosition(node.getStart(parsed));
      found.push({ name: node.text, line: lc.line + 1, character: lc.character + 1 });
    }
    ts.forEachChild(node, walk);
  };
  walk(parsed);
  return found;
};
