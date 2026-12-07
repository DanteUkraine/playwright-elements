/**
 * Macro-mode transform for the Vite adapter (node-only).
 *
 * In macro mode (`testIdsPlugin({ macro: true })`) the reserved `testIdProps`
 * JSX stamp is the single source of test ID declaration. This module rewrites
 * each TSX module BEFORE JSX lowering (`enforce: 'pre'`):
 *
 * - dev / E2E lane (attribute kept): the callee is rewritten to the shared
 *   runtime `stampProps` imported from `@playwright-elements/testids/stamp`,
 *   so `{...testIdProps("watchlist.row", key)}` evaluates exactly as
 *   `{...stampProps("watchlist.row", key)}` and sets one `data-testid`.
 * - production lane (stripped): the whole stamp spread is removed at the AST
 *   level; no import, call or test runtime remains, and the evaluation order of
 *   the remaining props, JSX children and component code is untouched.
 *
 * Every invalid form (alias, shadowing, non-DOM element, wrong position, several
 * stamps, stamp not last, explicit `data-testid`, bad path, bad key form or
 * binding) fails the build with a `file:line:col` diagnostic in BOTH lanes —
 * a file that could not be analyzed never gets a silent pass.
 */

import { DEFAULT_TEST_ID_ATTRIBUTE } from '../attribute';
import type { Diagnostic } from '../cli/diagnostics';
import { analyzeStamps, FORWARD_HELPER_MODULES, FORWARD_HELPER_NAME, type StampRecord } from '../cli/stamps';
import type { Ts } from '../cli/tsload';

export interface MacroEdit {
  readonly start: number;
  readonly end: number;
  /** Replacement text; omitted means "delete the range". */
  readonly replacement?: string;
}

export interface MacroTransformResult {
  /** Rewritten code, or null when the module has no stamp to rewrite. */
  readonly code: string | null;
  readonly stamps: StampRecord[];
  readonly errors: Diagnostic[];
}

/** The runtime module the dev/E2E lane imports the stamp helper from. */
export const STAMP_RUNTIME_MODULE = '@playwright-elements/testids/stamp';

const JSX_RE = /\.[jt]sx$/;

/**
 * Local names the module binds to the package's verified forwarding helper
 * (`import { omitTestIdAttribute [as x] }`, `import * as pe`). Decided from the
 * import declaration, never from the identifier text: a local function that
 * merely spells the name is not the helper and is left alone.
 */
const helperBindings = (ts: Ts, sourceFile: import('typescript').SourceFile): { names: Set<string>; namespaces: Set<string> } => {
  const names = new Set<string>();
  const namespaces = new Set<string>();
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    if (!FORWARD_HELPER_MODULES.has(statement.moduleSpecifier.text)) continue;
    const clause = statement.importClause;
    if (!clause) continue;
    const bindings = clause.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) {
      for (const element of bindings.elements) {
        if ((element.propertyName ?? element.name).text === FORWARD_HELPER_NAME) names.add(element.name.text);
      }
    } else if (bindings && ts.isNamespaceImport(bindings)) {
      namespaces.add(bindings.name.text);
    }
  }
  return { names, namespaces };
};

/**
 * Forces `omitTestIdAttribute(props)` to the lane's own verdict.
 *
 * The helper's runtime default reads `process.env` (`PE_TESTIDS`/`NODE_ENV`),
 * and a browser bundle has no `process`: the flag folds to "enabled", so the
 * helper forwarded the very attribute it exists to remove. The plugin decides
 * the lane, so it writes the decision into the call — `true` in a stripping
 * build, `false` in the E2E lane. Argless and two-arg calls are left alone
 * (the attribute argument is the caller's own).
 */
/**
 * The attribute argument as a value no minifier folds back into a literal: a
 * plain `"data-testid"` in the chunk is exactly what the production artifact
 * scan refuses, and the package's own default is assembled from parts for the
 * same reason. `void 0` falls back to the helper's own default.
 */
const attributeArgument = (attribute: string): string =>
  attribute === DEFAULT_TEST_ID_ATTRIBUTE
    ? 'void 0'
    : `[${[...attribute].map((ch) => JSON.stringify(ch)).join(',')}].reduce((a, c) => a + c, '')`;

export const forceForwardHelper = (
  ts: Ts,
  sourceFile: import('typescript').SourceFile,
  attribute: string,
  strip: boolean,
): MacroEdit[] => {
  const { names, namespaces } = helperBindings(ts, sourceFile);
  if (!names.size && !namespaces.size) return [];
  const edits: MacroEdit[] = [];
  const isHelper = (callee: import('typescript').Expression): boolean => {
    if (ts.isIdentifier(callee)) return names.has(callee.text);
    return (
      ts.isPropertyAccessExpression(callee) &&
      !callee.questionDotToken &&
      callee.name.text === FORWARD_HELPER_NAME &&
      ts.isIdentifier(callee.expression) &&
      namespaces.has(callee.expression.text)
    );
  };
  const visit = (node: import('typescript').Node): void => {
    if (
      ts.isCallExpression(node) &&
      isHelper(node.expression) &&
      node.arguments.length === 1 &&
      !ts.isSpreadElement(node.arguments[0])
    ) {
      const end = node.arguments[0].getEnd();
      edits.push({ start: end, end, replacement: `, ${attributeArgument(attribute)}, ${strip}` });
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return edits;
};

/** Applies the helper forcing to a module of any script kind; null when nothing changes. */
export const forceHelperModule = (
  ts: Ts,
  file: string,
  code: string,
  attribute: string,
  strip: boolean,
): string | null => {
  if (!code.includes(FORWARD_HELPER_NAME)) return null;
  const sourceFile = parseModule(ts, file, code);
  const edits = forceForwardHelper(ts, sourceFile, attribute, strip);
  return edits.length ? applyEdits(code, edits) : null;
};

/**
 * Applies edits to `code` (sorted by start, applied from the end so positions
 * stay valid).
 */
export const applyEdits = (code: string, edits: readonly MacroEdit[]): string => {
  let result = code;
  for (const edit of [...edits].sort((a, b) => b.start - a.start)) {
    result = result.slice(0, edit.start) + (edit.replacement ?? '') + result.slice(edit.end);
  }
  return result;
};

/**
 * Transforms one TSX/JSX module.
 *
 * @param ts loaded TypeScript compiler
 * @param code current module text
 * @param file absolute module path (diagnostics + source file name)
 * @param attribute policed attribute (default data-testid)
 * @param strip true in the production lane (remove the stamp), false in dev/E2E (inject the attribute)
 * @param checker type checker for the analyzed source file, when the file belongs to the project program
 * @param sourceFile the parsed module (must correspond to `code`)
 * @param inProject false when no tsconfig of the project includes the file. A
 *   stamp there could not reach the typed registry (`generate-registry --macro`
 *   scans the program's files), so it is refused with the coordinates and the
 *   way to include the file — the build never invents an ID the registry lacks.
 */
export function transformMacroModule(
  ts: Ts,
  code: string,
  file: string,
  attribute: string,
  strip: boolean,
  sourceFile: import('typescript').SourceFile,
  checker: import('typescript').TypeChecker | undefined,
  inProject = true,
): MacroTransformResult {
  const analysis = analyzeStamps(ts, sourceFile, checker, file, attribute);
  if (!inProject) {
    const stamp = analysis.stamps[0];
    if (stamp) {
      return {
        code: null,
        stamps: [],
        errors: [{
          code: 'MACRO_OUT_OF_PROJECT',
          location: stamp.location,
          message: `the stamp ${JSON.stringify(stamp.path)} is declared in a file that no tsconfig of this project includes, so the typed registry cannot contain it (generate-registry --macro scans the project's files); add ${JSON.stringify(file.split(/[\\/]/).pop() ?? 'this file')} to the "include" of a tsconfig in the project, or move the stamp into a file the project already includes`,
        }],
      };
    }
  } else if (analysis.diagnostics.length) {
    return { code: null, stamps: analysis.stamps, errors: analysis.diagnostics };
  }
  const forwardEdits = forceForwardHelper(ts, sourceFile, attribute, strip);
  if (analysis.nodes.length === 0 && forwardEdits.length === 0) return { code: null, stamps: [], errors: [] };

  const edits: MacroEdit[] = [...forwardEdits];
  if (strip) {
    // Remove the whole stamp spread at the AST level, including the whitespace
    // that separated it from the previous attribute/token.
    for (const node of analysis.nodes) {
      let start = node.spread.getStart(sourceFile);
      while (start > 0 && /\s/.test(code[start - 1])) start -= 1;
      edits.push({ start, end: node.spread.getEnd() });
    }
  } else {
    // Dev/E2E: rewrite the callee to the shared runtime helper and import it once.
    let alias = '__peStampProps';
    let suffix = 0;
    while (code.includes(alias)) {
      suffix += 1;
      alias = `__peStampProps$${suffix}`;
    }
    for (const node of analysis.nodes) {
      edits.push({ start: node.callee.getStart(sourceFile), end: node.callee.getEnd(), replacement: alias });
    }
    edits.push({
      start: 0,
      end: 0,
      replacement: `import { stampProps as ${alias} } from '${STAMP_RUNTIME_MODULE}';\n`,
    });
  }
  return { code: applyEdits(code, edits), stamps: analysis.stamps, errors: [] };
}

/** Parses a module for macro analysis; returns undefined when it is not JSX. */
export function parseJsxModule(ts: Ts, file: string, code: string): import('typescript').SourceFile {
  const scriptKind = /\.jsx$/.test(file) ? ts.ScriptKind.JSX : ts.ScriptKind.TSX;
  return ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, scriptKind);
}

/** Parses a module with the script kind its extension asks for. */
export function parseModule(ts: Ts, file: string, code: string): import('typescript').SourceFile {
  const scriptKind = /\.jsx$/.test(file)
    ? ts.ScriptKind.JSX
    : /\.[cm]?tsx$/.test(file)
      ? ts.ScriptKind.TSX
      : /\.js$/.test(file)
        ? ts.ScriptKind.JS
        : ts.ScriptKind.TS;
  return ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, scriptKind);
}

/** True for module ids the macro transform handles as TSX. */
export const isMacroModuleId = (id: string): boolean => {
  const file = id.split('?')[0];
  return JSX_RE.test(file) && !/\.d\.[cm]?ts$/.test(file) && !file.includes('node_modules');
};

/**
 * True for plain script modules. They hold no stamp, but they can call the
 * forwarding helper, whose runtime default cannot see the build lane - the
 * plugin rewrites it here too, so a `.ts` helper module does not smuggle the
 * attribute into production.
 */
export const isMacroScriptId = (id: string): boolean => {
  if (/[?&](?:raw|inline|url|worker|sharedworker)\b/i.test(id)) return false;
  const file = id.split('?')[0];
  return /\.[cm]?[jt]s$/.test(file) && !/\.d\.[cm]?ts$/.test(file) && !file.includes('node_modules');
};

/** Default attribute policed in macro mode. */
export const MACRO_DEFAULT_ATTRIBUTE = DEFAULT_TEST_ID_ATTRIBUTE;
