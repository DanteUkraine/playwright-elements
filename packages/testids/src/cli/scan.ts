/**
 * Project scanning (node-only).
 *
 * Default: find the nearest tsconfig.json walking up from the cwd and use its
 * parsed file list. Without a tsconfig: deterministic fallback scan of src/
 * for .ts/.tsx. Generated output, tests, .d.ts, dependencies and build
 * artifacts are excluded from the default scan.
 */

import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { Ts } from './tsload';
import { Failure, fail, type Diagnostic } from './diagnostics';

export interface ProjectSpec {
  /** Project root: dirname of the tsconfig, or the cwd for the fallback scan. */
  readonly root: string;
  readonly tsconfig?: string;
  readonly files: readonly string[];
  readonly options: unknown;
  /**
   * What the resolution could not see. The fallback scan guesses the file set
   * from a directory walk, so it must say which guesses it made: a narrow gate
   * that stays quiet is indistinguishable from a complete one.
   */
  readonly notes?: readonly string[];
  /**
   * Every project config in the tree — the root config plus every referenced
   * one, recursively — each with its own file list and compiler options. A
   * monorepo's subprojects can map the same path alias (`@kit`) to different
   * modules, so each must be analyzed with its own resolution context; merging
   * the options into one program made the result depend on the reference order.
   */
  readonly projects: readonly SubProject[];
}

export interface SubProject {
  /** Dirname of this project's tsconfig (the cwd for the fallback scan). */
  readonly root: string;
  readonly tsconfig?: string;
  readonly files: readonly string[];
  readonly options: unknown;
}

const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$/;
/** True for a test file, by its name. */
export const isTestFile = (file: string): boolean => TEST_FILE.test(file);
const DECLARATION_FILE = /\.d\.ts$/;
const BUILD_DIR = /^(node_modules|dist|build|out|coverage|lib|\.next|\.turbo)$/;

/** Whether the scan reads a file of this name at all, before any tsconfig is asked. */
export const isScannable = (file: string, outFile: string | undefined): boolean => {
  const name = file.replace(/\\/g, '/');
  if (DECLARATION_FILE.test(name) || isTestFile(name)) return false;
  if (!/\.[cm]?[jt]sx?$/.test(name)) return false;
  if (outFile) {
    const outName = outFile.replace(/\\/g, '/');
    if (name === outName) return false;
    // On Windows the same file can arrive under different spellings (8.3
    // short names, drive-letter case, realpath vs cwd vs compiler-normalized
    // paths), so the exact string compare above can miss; the real path and,
    // on win32, a case-insensitive compare decide.
    try {
      if (realpathSync(file) === realpathSync(outFile)) return false;
    } catch {
      // a missing file is simply scannable
    }
    if (process.platform === 'win32' && name.toLowerCase() === outName.toLowerCase()) return false;
  }
  return true;
};

const walk = (dir: string, acc: string[]): void => {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.') || BUILD_DIR.test(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, acc);
    else if (entry.isFile()) acc.push(full);
  }
};

function findTsconfig(start: string): string | undefined {
  let dir = resolve(start);
  for (;;) {
    const candidate = join(dir, 'tsconfig.json');
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * The project path in the form the compiler expects.
 *
 * TypeScript normalizes the name of the config file it parses and asserts that
 * the name it was handed already matches — the assertion fires only when there
 * are parse diagnostics to attach, i.e. exactly on a malformed project file. A
 * Windows path arrives with backslashes and fails that assertion instead of
 * reporting the parse error, so on Windows the compiler gets forward slashes.
 * On POSIX a backslash is an ordinary filename character (`ts\config.json` is
 * one file, not a directory), so the path is handed over unchanged there.
 */
export const compilerPathFor = (file: string, platform: string = process.platform): string =>
  platform === 'win32' ? file.replace(/\\/g, '/') : file;

const compilerPath = (file: string): string => compilerPathFor(file);

/** The config file a project reference names: `./app` means `./app/tsconfig.json`. */
const referenceConfigPath = (baseDir: string, referencePath: string): string => {
  const absolute = isAbsolute(referencePath) ? referencePath : resolve(baseDir, referencePath);
  return /\.json$/i.test(absolute) ? absolute : join(absolute, 'tsconfig.json');
};

/**
 * Reads and parses ONE project file (no references). The compiler is a
 * third-party seam, and it is not guaranteed to answer with a diagnostic:
 * some builds throw on a malformed project file instead. A project file we
 * cannot read stays a project-file problem — TSCONFIG, exit 2, with the
 * compiler's own message — and never becomes an unanticipated exit 3.
 */
function parseConfigFile(ts: Ts, tsconfig: string): { files: string[]; options: Record<string, unknown>; references: string[] } {
  const projectFile = compilerPath(tsconfig);
  let read: ReturnType<Ts['readConfigFile']>;
  try {
    read = ts.readConfigFile(projectFile, ts.sys.readFile);
  } catch (error) {
    fail('TSCONFIG', tsconfig, messageOf(error));
  }
  if (read.error) {
    throw new Failure([
      {
        code: 'TSCONFIG',
        location: tsconfig,
        message: ts.flattenDiagnosticMessageText(read.error.messageText, '\n'),
      },
    ]);
  }
  let parsed: ReturnType<Ts['parseJsonConfigFileContent']>;
  try {
    parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, dirname(projectFile));
  } catch (error) {
    fail('TSCONFIG', tsconfig, messageOf(error));
  }
  if (parsed.errors.length) {
    throw new Failure(
      parsed.errors.map((error): Diagnostic => ({
        code: 'TSCONFIG',
        location: tsconfig,
        message: ts.flattenDiagnosticMessageText(error.messageText, '\n'),
      })),
    );
  }
  return {
    files: parsed.fileNames.map((f) => resolve(f)),
    options: { ...(parsed.options as Record<string, unknown>) },
    references: (parsed.projectReferences ?? []).map((reference) => referenceConfigPath(dirname(projectFile), reference.path)),
  };
}

/**
 * The whole project tree: the config itself plus every reference, recursively.
 * Each entry keeps its own file list and compiler options — a solution-style
 * root config (`"files": []` + `references`) carries no sources of its own,
 * the referenced projects supply them, and each subproject's `paths`/`baseUrl`
 * apply only to its own files, so a bare `generate-registry` works in a
 * monorepo without an explicit --project and without the reference order
 * leaking one project's aliases into another.
 */
function collectProjects(ts: Ts, tsconfig: string, seen: Set<string>, acc: { root: string; tsconfig: string; files: string[]; options: Record<string, unknown> }[]): void {
  const canonical = resolve(tsconfig);
  if (seen.has(canonical)) return;
  seen.add(canonical);
  const parsed = parseConfigFile(ts, tsconfig);
  acc.push({ root: dirname(tsconfig), tsconfig, files: parsed.files, options: parsed.options });
  for (const reference of parsed.references) {
    collectProjects(ts, reference, seen, acc);
  }
}

/**
 * Resolves the project to scan.
 *
 * @param ts loaded compiler
 * @param cwd working directory
 * @param projectFlag explicit `--project` tsconfig path (absolute or relative to cwd)
 * @param outFile absolute path of the output module (excluded from the scan)
 */
export function resolveProject(ts: Ts, cwd: string, projectFlag: string | undefined, outFile: string | undefined): ProjectSpec {
  const build = (tsconfig: string): ProjectSpec => {
    const collected: { root: string; tsconfig: string; files: string[]; options: Record<string, unknown> }[] = [];
    collectProjects(ts, tsconfig, new Set(), collected);
    const projects: SubProject[] = collected.map((project) => ({
      root: project.root,
      tsconfig: project.tsconfig,
      files: project.files.filter((f) => isScannable(f, outFile)).sort(),
      options: project.options,
    }));
    // The union drives the NO_SOURCES check, the input fingerprint and the
    // scannable filter; analysis runs per subproject (see program.ts).
    const files = [...new Set(projects.flatMap((project) => project.files))].sort();
    // Merged options kept for callers that only need a coarse view; the root
    // config wins over earlier references, as before.
    let options: Record<string, unknown> = { ...collected[0].options };
    for (const project of collected.slice(1)) {
      options = { ...project.options, ...options };
    }
    return { root: dirname(tsconfig), tsconfig, files, options, projects };
  };
  if (projectFlag) {
    const tsconfig = isAbsolute(projectFlag) ? projectFlag : resolve(cwd, projectFlag);
    if (!existsSync(tsconfig)) {
      throw new Failure([{ code: 'TSCONFIG', location: tsconfig, message: 'tsconfig not found' }]);
    }
    return build(tsconfig);
  }
  const found = findTsconfig(cwd);
  if (found) return build(found);
  // Fallback: deterministic scan of src/ for TS/TSX sources.
  const root = resolve(cwd);
  const acc: string[] = [];
  const srcDir = join(root, 'src');
  walk(srcDir, acc);
  const options = {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.ReactJSX,
    strict: true,
    skipLibCheck: true,
    allowJs: false,
  };
  const files = acc.map((f) => resolve(f)).filter((f) => isScannable(f, outFile)).sort();
  const notes = [
    `no tsconfig.json found: only ${existsSync(srcDir) ? 'src/' : 'the working directory'} was scanned, and only its TypeScript sources. A tsconfig names the project; this walk guesses it, so a source outside that root, or inside a build directory (${BUILD_DIR.source}), was NOT scanned and a stamp there is missing from the registry.`,
  ];
  return { root, files, options, notes, projects: [{ root, files, options }] };
}

/** True when the file is one of the project sources (not a lib file). */
export function isProjectFile(project: ProjectSpec, file: string): boolean {
  return project.files.includes(resolve(file));
}

/**
 * Project root without parsing the project file: the generator reads exactly one
 * `--from` file, so a root tsconfig whose `include` matches nothing (or whose
 * parse would error) must not block it - only the root directory matters.
 */
export function resolveProjectRoot(cwd: string, projectFlag: string | undefined): { root: string; tsconfig?: string } {
  if (projectFlag) {
    const tsconfig = isAbsolute(projectFlag) ? projectFlag : resolve(cwd, projectFlag);
    if (!existsSync(tsconfig)) {
      throw new Failure([{ code: 'TSCONFIG', location: tsconfig, message: 'tsconfig not found' }]);
    }
    return { root: dirname(tsconfig), tsconfig };
  }
  const found = findTsconfig(cwd);
  return found ? { root: dirname(found), tsconfig: found } : { root: resolve(cwd) };
}
