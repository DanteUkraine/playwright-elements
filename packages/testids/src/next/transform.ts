/**
 * One module through the shared transform, the way the esbuild adapter's
 * `onLoad` does it (node-only): a stamp module is rewritten by the lane, and a
 * plain module gets the lane pinned into its `omitTestIdAttribute` calls.
 * Next.js compiles JSX in a `.js`, `.mjs` or `.cjs` module too, so such a module
 * is held to a `.jsx` module's rules, except that it may not declare a stamp.
 */

import type { Diagnostic } from '../cli/diagnostics';
import type { Ts } from '../cli/tsload';
import { forceHelperModule, isMacroModuleId, isMacroScriptId, MACRO_DEFAULT_ATTRIBUTE, parseJsxModule, transformMacroModule } from '../vite/macro';
import type { ProjectModule } from '../vite/project';
import { lineShiftMap } from '../vite/source-map';

export interface ModuleResult {
  readonly code: string | null;
  readonly map: unknown;
  readonly errors: Diagnostic[];
}

/**
 * `entry` is the module as the project analysis read it, when its text is the
 * text in `code`; without it the module is judged as one no tsconfig includes.
 * `forwarding`: the build names forwarding components.
 */
export function transformModule(
  ts: Ts,
  file: string,
  code: string,
  strip: boolean,
  entry: ProjectModule | undefined,
  forwarding: boolean,
): ModuleResult {
  const script = isMacroScriptId(file) && /\.[cm]?js$/.test(file);
  if (isMacroModuleId(file) || script) {
    const sourceFile = entry ? entry.sourceFile : parseJsxModule(ts, file, code);
    const forward = entry ? entry.forward : forwarding ? 'unread' : undefined;
    const result = transformMacroModule(ts, code, file, MACRO_DEFAULT_ATTRIBUTE, strip, sourceFile, entry?.checker, entry !== undefined, forward);
    const stamp = script ? result.stamps[0] : undefined;
    if (stamp) return { code: null, map: null, errors: [...result.errors, scriptStamp(stamp.path, stamp.location, file)] };
    const map = result.code === null ? null : lineShiftMap(code, result.code, result.edits ?? [], file);
    return { code: result.code, map, errors: result.errors };
  }
  if (!isMacroScriptId(file)) return { code: null, map: null, errors: [] };
  return { code: forceHelperModule(ts, code, MACRO_DEFAULT_ATTRIBUTE, strip, entry), map: null, errors: [] };
}

/** The registry is generated from `.tsx` and `.jsx` modules, so a stamp elsewhere would be an ID it lacks. */
const scriptStamp = (path: string, location: string, file: string): Diagnostic => ({
  code: 'MACRO_SCRIPT_MODULE',
  location,
  message: `the stamp ${JSON.stringify(path)} is declared in ${JSON.stringify(file.split(/[\\/]/).pop() ?? 'this file')}: Next.js compiles the JSX of a .js module, but generate-registry reads stamps from .tsx and .jsx modules only, so the typed registry cannot contain it; rename the module to .jsx`,
});
