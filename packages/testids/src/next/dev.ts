/**
 * The project `next dev` keeps between edits, in the process that evaluated
 * the config (node-only).
 *
 * A whole-project analysis of a large project takes seconds; an edit should
 * not. Each subproject is held by a language service that re-reads only the
 * files whose version changed, and every module's records remember the version
 * of the file they were read from. An edit the loader sends here is analysed
 * with its text; the other listed modules count as they are on disk, re-read
 * when their file changed and dropped when it is gone or no subproject lists it.
 *
 * Judged here are the edits the loader sends: one whose text is the startup
 * text is served from the cache without asking, so a clash only a revert
 * creates waits for the next build, and a module whose own file did not change
 * is not judged again (a key type changed in `types.ts` does not re-judge
 * `Row.tsx`). The project is read again when a module no subproject lists
 * arrives; a tsconfig edit takes full effect when next dev restarts.
 */

import { statSync } from 'node:fs';
import type { Diagnostic } from '../cli/diagnostics';
import { resolveForwardEntries, type ForwardEntry, type ForwardMatcher } from '../cli/forward';
import { resolveProject } from '../cli/scan';
import { dedupeStamps, validateStamps, type StampRecord } from '../cli/stamps';
import type { Ts } from '../cli/tsload';
import { pathKey } from '../vite/paths';
import { analyzeModule, type ProjectAnalysis, type ProjectModule } from '../vite/project';

type SubProject = ReturnType<typeof resolveProject>['projects'][number];

interface Held {
  sub: SubProject;
  /** pathKey -> the spelling the subproject lists. */
  files: Map<string, string>;
  service?: import('typescript').LanguageService;
}

interface Records {
  readonly diagnostics: Diagnostic[];
  readonly stamps: StampRecord[];
  /** The version of the file they were read from. */
  version: string | undefined;
}

export interface DevProject {
  /** The edited module's analysis, or no entry when no subproject lists it. */
  judge(file: string, code: string): { entry: ProjectModule | undefined; diagnostics: Diagnostic[] };
}

const fileOf = (location: string | undefined): string | undefined => {
  const at = location?.match(/^(.*):\d+:\d+$/)?.[1];
  return at === undefined ? undefined : pathKey(at);
};

/** The diagnostics that concern one module: its own, or a project rule it takes part in. */
export const concerning = (diagnostics: readonly Diagnostic[], file: string): Diagnostic[] =>
  diagnostics.filter((diagnostic) => {
    const at = fileOf(diagnostic.location);
    if (at === undefined || at === file) return true;
    return (diagnostic.related ?? '').split(/,\s*/).some((related) => fileOf(related) === file);
  });

/** A file's version on disk, or undefined when it is gone; a file system with coarse modification times can miss a same-size save. */
const readVersion = (file: string): string | undefined => {
  try {
    const stat = statSync(file, { bigint: true });
    return `${stat.mtimeNs}:${stat.size}`;
  } catch {
    return undefined;
  }
};

export function createDevProject(
  ts: Ts,
  root: string,
  registry: string,
  forward: readonly ForwardEntry[],
  skip: (file: string) => boolean,
  seed: ProjectAnalysis | undefined,
): DevProject {
  const held = new Map<string, Held>();
  /** The text of the module being judged: it stands for the file on disk for that request only. */
  let editing: { file: string; text: string; version: string } | undefined;
  let edits = 0;
  let records: Map<string, Records> | undefined;
  /** Modules no subproject lists: judged out of the project until next dev restarts. */
  const unplaced = new Set<string>();
  let projectRoot = root;
  /** `pathKey` reads the file system; the service asks for every file on every edit. */
  const keys = new Map<string, string>();
  /** Each file is read once per edit, by the service and by the records alike. */
  const versions = new Map<string, string | undefined>();
  const versionOf = (file: string): string | undefined => {
    if (!versions.has(file)) versions.set(file, readVersion(file));
    return versions.get(file);
  };
  const keyOf = (file: string): string => {
    let key = keys.get(file);
    if (key === undefined) keys.set(file, (key = pathKey(file)));
    return key;
  };

  const refresh = (): void => {
    const spec = resolveProject(ts, root, undefined, registry || undefined);
    projectRoot = spec.root;
    const seen = new Set<string>();
    for (const sub of spec.projects) {
      const key = sub.tsconfig ?? sub.root;
      seen.add(key);
      const files = new Map(sub.files.filter((file) => !skip(file)).map((file) => [keyOf(file), file] as const));
      const known = held.get(key);
      if (known) {
        known.sub = sub;
        known.files = files;
      } else held.set(key, { sub, files });
    }
    for (const key of [...held.keys()]) if (!seen.has(key)) held.delete(key);
  };

  const serviceOf = (entry: Held): import('typescript').LanguageService => {
    if (entry.service) return entry.service;
    const host: import('typescript').LanguageServiceHost = {
      // The files the build's program has: what Next.js writes under its dist directory is read, not judged.
      getScriptFileNames: () => [...entry.sub.files],
      getScriptVersion: (file) => (editing?.file === keyOf(file) ? editing.version : (versionOf(file) ?? 'missing')),
      getScriptSnapshot: (file) => {
        const text = editing?.file === keyOf(file) ? editing.text : ts.sys.readFile(file);
        return text === undefined ? undefined : ts.ScriptSnapshot.fromString(text);
      },
      getCurrentDirectory: () => entry.sub.root,
      getCompilationSettings: () => entry.sub.options as import('typescript').CompilerOptions,
      getDefaultLibFileName: (options) => ts.getDefaultLibFilePath(options),
      fileExists: ts.sys.fileExists,
      readFile: ts.sys.readFile,
      readDirectory: ts.sys.readDirectory,
      directoryExists: ts.sys.directoryExists,
      getDirectories: ts.sys.getDirectories,
      realpath: ts.sys.realpath,
      useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
    };
    entry.service = ts.createLanguageService(host, ts.createDocumentRegistry(ts.sys.useCaseSensitiveFileNames));
    return entry.service;
  };

  /** One subproject's program as it is now, with its checker and forwarding matcher. */
  const stateOf = (entry: Held): { program: import('typescript').Program; checker: import('typescript').TypeChecker; matches: ForwardMatcher } | undefined => {
    const program = serviceOf(entry).getProgram();
    if (!program) return undefined;
    return { program, checker: program.getTypeChecker(), matches: resolveForwardEntries(ts, program, projectRoot, forward).matches };
  };

  /**
   * Brings every module's records to the files as they are: a module whose file
   * changed is read again, one no subproject lists or whose file is gone is
   * dropped. Without the startup analysis, the first call reads every module.
   */
  const sync = (except: string): Map<string, Records> => {
    const all = (records ??= new Map());
    const listed = new Set<string>();
    for (const entry of held.values()) {
      let state: ReturnType<typeof stateOf>;
      for (const [key, file] of entry.files) {
        listed.add(key);
        if (key === except) continue;
        const version = versionOf(file);
        const known = all.get(key);
        if (version === undefined) {
          all.delete(key);
          continue;
        }
        if (known && known.version === version) continue;
        state ??= stateOf(entry);
        const sourceFile = state?.program.getSourceFile(file);
        if (!state || !sourceFile) continue;
        all.set(key, { ...analyzeModule(ts, sourceFile, state.checker, file, state.matches), version });
      }
    }
    for (const key of [...all.keys()]) if (!listed.has(key)) all.delete(key);
    return all;
  };

  refresh();
  if (seed) {
    // Only the records: the startup program is left to the collector.
    records = new Map();
    const of = (key: string): Records => {
      let known = records!.get(key);
      if (!known) records!.set(key, (known = { diagnostics: [], stamps: [], version: undefined }));
      return known;
    };
    for (const stamp of seed.stamps) of(fileOf(stamp.location) ?? '').stamps.push(stamp);
    for (const diagnostic of seed.diagnostics) of(fileOf(diagnostic.location) ?? '').diagnostics.push(diagnostic);
    for (const entry of held.values()) {
      for (const [key, file] of entry.files) {
        // A file saved since the analysis read it is read again by the first edit.
        const version = versionOf(file);
        of(key).version = seed.modules.get(key)?.sourceFile.text === ts.sys.readFile(file) ? version : undefined;
      }
    }
  }
  const placed = (file: string): Held | undefined => [...held.values()].find((entry) => entry.files.has(file));

  return {
    judge(file, code) {
      let entry = placed(file);
      if (!entry && !unplaced.has(file)) {
        // A module created after next dev started joins its subproject here.
        refresh();
        entry = placed(file);
        if (!entry) unplaced.add(file);
      }
      if (!entry) return { entry: undefined, diagnostics: [] };
      const spelling = entry.files.get(file)!;
      versions.clear();
      editing = { file, text: code, version: `edit-${(edits += 1)}` };
      try {
        const all = sync(file);
        const state = stateOf(entry);
        const sourceFile = state?.program.getSourceFile(spelling);
        if (!state || !sourceFile) return { entry: undefined, diagnostics: [] };
        const own = analyzeModule(ts, sourceFile, state.checker, spelling, state.matches);
        // Read again from disk by the next edit when the disk already holds another text.
        const version = readVersion(spelling);
        all.set(file, { ...own, version: ts.sys.readFile(spelling) === code ? version : undefined });
        const stamps = dedupeStamps([...all.values()].flatMap((records) => records.stamps));
        return {
          entry: { program: state.program, sourceFile, checker: state.checker, forward: state.matches },
          diagnostics: concerning([...own.diagnostics, ...validateStamps(stamps)], file),
        };
      } finally {
        editing = undefined;
      }
    },
  };
}
