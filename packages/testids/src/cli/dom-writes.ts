/**
 * The hand-written DOM write, in any module (node-only).
 *
 * The artifact scan can only prove what it can read: a chunk that still names
 * `data-testid` fails `RETAINED_ATTRIBUTE` *after* the build, and by then the
 * cause is a module someone wrote by hand. The three spellings that produce an
 * attribute without a stamp are
 *
 *   element.setAttribute('data-testid', value)      // or setAttributeNS(ns, ...)
 *   element.dataset.testid = value                  // or dataset['testid']
 *   markup.innerHTML = '<li data-testid="row">'     // a string literal
 *
 * All three are `RAW_ATTRIBUTE`: same code, same catalogue, a fix that works
 * in both lanes. A name computed at runtime (`setAttribute(name, …)`) is not
 * readable statically and stays the artifact scan's problem; this check does
 * not guess.
 *
 * Framework-neutral by construction: it reads the DOM API surface, not JSX, a
 * template syntax or a framework component.
 */

import type { Diagnostic } from './diagnostics';
import type { Ts } from './tsload';

type SourceFile = import('typescript').SourceFile;

/** The `dataset` spelling of an attribute: `data-testid` → `testid`. */
const datasetNameOf = (attribute: string): string =>
  attribute
    .replace(/^data-/, '')
    .replace(/-([A-Za-z0-9])/g, (_, letter: string) => letter.toUpperCase());

export function analyzeDomWrites(ts: Ts, sourceFile: SourceFile, file: string, attribute: string): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const policed = attribute.toLowerCase();
  const datasetName = datasetNameOf(attribute);
  const at = (node: import('typescript').Node): string => {
    const pos = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
    return `${file}:${pos.line + 1}:${pos.character + 1}`;
  };
  const raw = (node: import('typescript').Node, spelling: string): void => {
    diagnostics.push({
      code: 'RAW_ATTRIBUTE',
      location: at(node),
      message: `this module writes ${JSON.stringify(spelling)} by hand, so macro mode cannot strip it and the artifact scan would fail on the chunk; take the value from the stamp instead - {...testIdProps("<path>")} in JSX, or Object.entries(testIds.props(stampId("<path>"))) where you spread it yourself`,
    });
  };
  const writesAttribute = (call: import('typescript').CallExpression): void => {
    const expression = call.expression;
    if (!ts.isPropertyAccessExpression(expression) || !ts.isIdentifier(expression.name)) return;
    const method = expression.name.text;
    const index = method === 'setAttribute' ? 0 : method === 'setAttributeNS' ? 1 : undefined;
    if (index === undefined) return;
    const value = call.arguments[index];
    if (value === undefined || !ts.isStringLiteralLike(value)) return;
    if (value.text.toLowerCase() !== policed) return;
    raw(value, value.text);
  };
  /** The assignment target of a `dataset` member, when the name is the attribute. */
  const datasetWrite = (node: import('typescript').Node): void => {
    const parent = node.parent;
    if (parent === undefined || !ts.isBinaryExpression(parent) || parent.left !== node) return;
    if (parent.operatorToken.kind < ts.SyntaxKind.FirstAssignment || parent.operatorToken.kind > ts.SyntaxKind.LastAssignment) return;
    let name: string | undefined;
    let owner: import('typescript').Node | undefined;
    if (ts.isPropertyAccessExpression(node)) {
      name = node.name.text;
      owner = node.expression;
    } else if (ts.isElementAccessExpression(node)) {
      if (ts.isStringLiteralLike(node.argumentExpression)) name = node.argumentExpression.text;
      owner = node.expression;
    }
    // `element.dataset.testid` and `element.dataset['testid']` both keep the
    // element (and the dataset object) to the left of the member we read.
    const dataset =
      owner !== undefined && ts.isPropertyAccessExpression(owner) && ts.isIdentifier(owner.name) && owner.name.text === 'dataset';
    if (dataset && name !== undefined && name.toLowerCase() === datasetName.toLowerCase()) raw(node, `${attribute} (dataset.${name})`);
  };
  const visit = (node: import('typescript').Node): void => {
    if (ts.isCallExpression(node)) writesAttribute(node);
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) datasetWrite(node);
    if (ts.isStringLiteralLike(node) && node.text.toLowerCase().includes(`${policed}=`)) {
      raw(node, policed);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return diagnostics;
}
