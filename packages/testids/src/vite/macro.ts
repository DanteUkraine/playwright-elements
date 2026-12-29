/**
 * Macro-mode transform for the Vite adapter (node-only).
 *
 * In macro mode (`testIdsPlugin()`) the reserved `testIdProps`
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
import type { ModuleForward } from '../cli/forward';
import { analyzeStamps, isForwardHelperSymbol, FORWARD_HELPER_NAME, type StampRecord } from '../cli/stamps';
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
  /** The edits that produced `code`, so a caller can map lines back. */
  readonly edits?: MacroEdit[];
}

/** The runtime module the dev/E2E lane imports the stamp helper from. */
export const STAMP_RUNTIME_MODULE = '@playwright-elements/testids/stamp';

const JSX_RE = /\.[jt]sx$/;

/**
 * Forces `omitTestIdAttribute(props)` to the lane's own verdict.
 *
 * The helper's runtime default reads `process.env` (`PE_TESTIDS`/`NODE_ENV`),
 * and a browser bundle has no `process`: the flag folds to "enabled", so the
 * helper forwarded the very attribute it exists to remove. The plugin decides
 * the lane, so it writes the decision into the call — `true` in a stripping
 * build, `false` in the E2E lane. The ONE- and TWO-argument forms are pinned
 * (the attribute argument stays the caller's own); a third argument is the
 * caller's explicit decision and is never rewritten. Only the one-argument form
 * is accepted as a verified spread on a DOM element.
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
  checker?: import('typescript').TypeChecker,
): MacroEdit[] => {
  const edits: MacroEdit[] = [];
  /**
   * The calls this rewrite owns: the binding at the call site must resolve,
   * through the program's checker, to the package import - so a local parameter
   * or function that merely spells the imported alias is never rewritten. Only
   * the one- and two-argument forms are pinned; a third argument is the
   * caller's explicit decision.
   */
  const isHelper = (callee: import('typescript').Expression): boolean =>
    isForwardHelperSymbol(ts, checker, callee);
  const visit = (node: import('typescript').Node): void => {
    if (
      ts.isCallExpression(node) &&
      !node.questionDotToken &&
      isHelper(node.expression) &&
      (node.arguments.length === 1 || node.arguments.length === 2) &&
      !node.arguments.some((argument) => ts.isSpreadElement(argument))
    ) {
      const last = node.arguments[node.arguments.length - 1];
      const suffix = node.arguments.length === 1 ? `${attributeArgument(attribute)}, ${strip}` : `${strip}`;
      edits.push({ start: last.getEnd(), end: last.getEnd(), replacement: `, ${suffix}` });
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return edits;
};

/**
 * Applies the helper forcing to a module of any script kind; null when nothing
 * changes. The call is only rewritten when a source file from the project
 * program (with its checker) is supplied: a fresh parse has no symbols, and
 * matching by text is exactly what injected the lane's arguments into a local
 * parameter that happened to spell an imported alias. A module outside every
 * program is left as written - the spreads it feeds are refused as opaque, so
 * no attribute can ride along unproven.
 */
export const helperEdits = (
  ts: Ts,
  code: string,
  attribute: string,
  strip: boolean,
  checked?: { readonly sourceFile: import('typescript').SourceFile; readonly checker: import('typescript').TypeChecker },
): MacroEdit[] => {
  if (!code.includes(FORWARD_HELPER_NAME) || !checked || checked.sourceFile.text !== code) return [];
  return forceForwardHelper(ts, checked.sourceFile, attribute, strip, checked.checker);
};

export const forceHelperModule = (
  ts: Ts,
  code: string,
  attribute: string,
  strip: boolean,
  checked?: { readonly sourceFile: import('typescript').SourceFile; readonly checker: import('typescript').TypeChecker },
): string | null => {
  const edits = helperEdits(ts, code, attribute, strip, checked);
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
 *   stamp there could not reach the typed registry (`generate-registry generate`
 *   scans the program's files), so it is refused with the coordinates and the
 *   way to include the file — the build never invents an ID the registry lacks.
 * @param keepLines true when the caller hands the result on with no source map
 *   (esbuild): every line keeps its number, so a line esbuild reports in the
 *   result is the module's. A column on a line the result changed is not.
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
  forward?: ModuleForward,
  keepLines = false,
): MacroTransformResult {
  const analysis = analyzeStamps(ts, sourceFile, checker, file, attribute, forward);
  const errors = [...analysis.diagnostics];
  if (!inProject) {
    const stamp = analysis.stamps[0];
    if (stamp) {
      errors.push({
        code: 'MACRO_OUT_OF_PROJECT',
        location: stamp.location,
        message: `the stamp ${JSON.stringify(stamp.path)} is declared in a file that no tsconfig of this project includes, so the typed registry cannot contain it (generate-registry generate scans the project's files); add ${JSON.stringify(file.split(/[\\/]/).pop() ?? 'this file')} to the "include" of a tsconfig in the project, or move the stamp into a file the project already includes`,
      });
    }
  }
  // Every analyzer diagnostic applies to a file Vite really bundles, whether or
  // not a tsconfig includes it: an unsafe spread or a raw attribute outside the
  // project ships exactly the same attribute, and the old `!inProject` branch
  // returned only the stamp it found, dropping the rest of the verdict.
  if (errors.length) return { code: null, stamps: analysis.stamps, errors };
  const forwardEdits = forceForwardHelper(ts, sourceFile, attribute, strip, checker);
  if (analysis.nodes.length === 0 && forwardEdits.length === 0) return { code: null, stamps: [], errors: [] };

  const edits: MacroEdit[] = [...forwardEdits];
  if (strip) {
    // Remove the whole stamp spread at the AST level, including the whitespace
    // that separated it from the previous attribute/token.
    for (const node of analysis.nodes) {
      let start = node.spread.getStart(sourceFile);
      while (start > 0 && /\s/.test(code[start - 1])) start -= 1;
      const end = node.spread.getEnd();
      edits.push(keepLines ? { start, end, replacement: code.slice(start, end).replace(/[^\r\n]/g, '') } : { start, end });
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
    // A directive (`'use client'`) is only one while it opens the module: an
    // import in front of it turns a client component into a server one.
    const prologue = directivePrologueEnd(ts, sourceFile);
    const runtimeImport = `import { stampProps as ${alias} } from '${STAMP_RUNTIME_MODULE}';`;
    // With keepLines the import shares the line it joins; after a directive, a semicolon ends the directive first.
    const separator = keepLines ? '' : '\n';
    edits.push(
      prologue === undefined
        ? { start: 0, end: 0, replacement: `${runtimeImport}${separator}` }
        : { start: prologue, end: prologue, replacement: `${keepLines && code[prologue - 1] !== ';' ? ';' : separator}${runtimeImport}` },
    );
  }
  return { code: applyEdits(code, edits), stamps: analysis.stamps, errors: [], edits };
}

/** The end of the module's last leading directive, or undefined when it has none. */
const directivePrologueEnd = (ts: Ts, sourceFile: import('typescript').SourceFile): number | undefined => {
  let end: number | undefined;
  for (const statement of sourceFile.statements) {
    if (!ts.isExpressionStatement(statement) || !ts.isStringLiteral(statement.expression)) break;
    end = statement.getEnd();
  }
  return end;
};

/** Parses a module for macro analysis; returns undefined when it is not JSX. */
export function parseJsxModule(ts: Ts, file: string, code: string): import('typescript').SourceFile {
  const scriptKind = /\.(?:jsx|[cm]?js)$/.test(file) ? ts.ScriptKind.JSX : ts.ScriptKind.TSX;
  return ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, scriptKind);
}

/** Parses a module with the script kind its extension asks for. */
export function parseModule(ts: Ts, file: string, code: string): import('typescript').SourceFile {
  const scriptKind = /\.jsx$/.test(file)
    ? ts.ScriptKind.JSX
    : /\.[cm]?tsx$/.test(file)
      ? ts.ScriptKind.TSX
      : // `[cm]?` like every other extension test in the package (`SOURCE_RE`,
        // `MODULE_TEST`, `DECLARATION`, `TEST_FILE`, `parseJsxModule`): without
        // it `.mjs` and `.cjs` matched nothing and fell through to `TS`.
        /\.[cm]?js$/.test(file)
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
