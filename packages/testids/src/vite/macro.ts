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
import { analyzeStamps, type StampRecord } from '../cli/stamps';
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
 */
export function transformMacroModule(
  ts: Ts,
  code: string,
  file: string,
  attribute: string,
  strip: boolean,
  sourceFile: import('typescript').SourceFile,
  checker: import('typescript').TypeChecker | undefined,
): MacroTransformResult {
  const analysis = analyzeStamps(ts, sourceFile, checker, file, attribute);
  if (analysis.diagnostics.length) {
    return { code: null, stamps: analysis.stamps, errors: analysis.diagnostics };
  }
  if (analysis.nodes.length === 0) return { code: null, stamps: [], errors: [] };

  const edits: MacroEdit[] = [];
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

/** True for module ids the macro transform handles. */
export const isMacroModuleId = (id: string): boolean => {
  const file = id.split('?')[0];
  return JSX_RE.test(file) && !/\.d\.[cm]?ts$/.test(file) && !file.includes('node_modules');
};

/** Default attribute policed in macro mode. */
export const MACRO_DEFAULT_ATTRIBUTE = DEFAULT_TEST_ID_ATTRIBUTE;
