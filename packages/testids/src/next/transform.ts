/**
 * One module through the shared transform, the way the esbuild adapter's
 * `onLoad` does it (node-only): a stamp module is rewritten by the lane, a
 * plain module gets the lane pinned into its `omitTestIdAttribute` calls, and
 * either is refused when it imports the generated registry.
 */

import type { Diagnostic } from '../cli/diagnostics';
import type { Ts } from '../cli/tsload';
import { forceHelperModule, isMacroModuleId, isMacroScriptId, MACRO_DEFAULT_ATTRIBUTE, parseJsxModule, parseModule, transformMacroModule } from '../vite/macro';
import type { ProjectModule } from '../vite/project';
import { importsRegistry, programResolver } from '../vite/project';
import { lineShiftMap } from '../vite/source-map';

export interface ModuleResult {
  readonly code: string | null;
  readonly map: unknown;
  readonly errors: Diagnostic[];
  readonly refused?: Diagnostic;
}

/**
 * `entry` is the module as the project analysis read it, when its text is the
 * text in `code`; without it the module is judged as one no tsconfig includes.
 */
export function transformModule(
  ts: Ts,
  file: string,
  code: string,
  strip: boolean,
  entry: ProjectModule | undefined,
  registryFile: string,
): ModuleResult {
  if (isMacroModuleId(file)) {
    const sourceFile = entry ? entry.sourceFile : parseJsxModule(ts, file, code);
    const refused = importsRegistry(ts, sourceFile, file, registryFile, entry && programResolver(ts, entry.program));
    const result = transformMacroModule(ts, code, file, MACRO_DEFAULT_ATTRIBUTE, strip, sourceFile, entry?.checker, entry !== undefined, entry?.forward);
    const map = result.code === null ? null : lineShiftMap(code, result.code, result.edits ?? [], file);
    return { code: result.code, map, errors: result.errors, refused };
  }
  if (!isMacroScriptId(file)) return { code: null, map: null, errors: [] };
  const sourceFile = entry ? entry.sourceFile : parseModule(ts, file, code);
  const refused = importsRegistry(ts, sourceFile, file, registryFile, entry && programResolver(ts, entry.program));
  return { code: forceHelperModule(ts, code, MACRO_DEFAULT_ATTRIBUTE, strip, entry), map: null, errors: [], refused };
}
