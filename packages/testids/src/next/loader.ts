/**
 * The loader `withTestIds` installs for Turbopack and webpack (node-only).
 *
 * It is thin on purpose: Next.js runs it in a pool of worker processes, and the
 * analysis it applies was done once, where the config was evaluated. A module
 * whose text is the analysed text gets the cached result. Any other module is
 * one the analysis did not read: in `next dev` that is an edit, and the dev
 * process that holds the program re-analyses it; in a build it is a module no
 * tsconfig includes, judged the way the other adapters judge one.
 */

import { connect } from 'node:net';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname } from 'node:path';
import { registryBundled, type Diagnostic } from '../cli/diagnostics';
import { flagVariant, isOwnPackageFile, pathKey } from '../vite/paths';
import { MODULE_EXTENSIONS, hashText, readJson, readTransformCache, type DevServerAddress, type LoaderOptions } from './cache';

interface LoaderContext {
  readonly resourcePath: string;
  getOptions(): LoaderOptions;
  async(): (error: Error | null, content?: string, map?: unknown) => void;
}

interface DevResponse {
  readonly code: string | null;
  readonly map: unknown;
  readonly errors: Diagnostic[];
}

const failure = (diagnostics: readonly Diagnostic[]): Error =>
  new Error(
    `[playwright-elements/testids] macro build failed:\n${diagnostics
      .map((d) => `  ${d.location ?? 'build'} [${d.code}] ${d.message}${d.related ? ` (see ${d.related})` : ''}`)
      .join('\n')}`,
  );

/** A Node timer's longest delay; `socket.setTimeout` cuts a longer one to it, with a warning. */
const MAX_TIMER_MS = 2 ** 31 - 1;

const inRange = (value: unknown, min: number, max: number): value is number => Number.isInteger(value) && (value as number) >= min && (value as number) <= max;

const isDiagnostic = (value: unknown): boolean =>
  typeof value === 'object' && value !== null && 'code' in value && typeof value.code === 'string' && 'message' in value && typeof value.message === 'string';

const isDevResponse = (value: unknown): value is DevResponse =>
  typeof value === 'object' &&
  value !== null &&
  'code' in value &&
  (value.code === null || typeof value.code === 'string') &&
  'errors' in value &&
  Array.isArray(value.errors) &&
  value.errors.every(isDiagnostic);

const askDevProcess = (addressFile: string, file: string, code: string): Promise<DevResponse> =>
  new Promise((resolve, reject) => {
    const { port, token, answerWithinMs } = readJson<Partial<DevServerAddress>>(addressFile) ?? {};
    if (!inRange(port, 1, 65_535) || typeof token !== 'string' || !inRange(answerWithinMs, 1, MAX_TIMER_MS)) {
      reject(new Error(`[playwright-elements/testids] ${file} changed after next dev started, and the process that re-analyses it left no address in ${addressFile}: restart next dev`));
      return;
    }
    let data = '';
    const socket = connect(port, '127.0.0.1', () => socket.end(`${token}\n${JSON.stringify({ file, code })}`));
    socket.setEncoding('utf8');
    socket.setTimeout(answerWithinMs, () => {
      socket.destroy();
      reject(new Error(`[playwright-elements/testids] the next dev process did not answer for ${file} within ${answerWithinMs / 1000} s: restart next dev`));
    });
    socket.on('data', (chunk: string) => {
      data += chunk;
    });
    socket.on('end', () => {
      let answer: unknown;
      try {
        answer = JSON.parse(data);
      } catch {
        answer = undefined;
      }
      if (isDevResponse(answer)) resolve(answer);
      else reject(new Error(`[playwright-elements/testids] the next dev process answered ${JSON.stringify(data.slice(0, 200))} for ${file}: restart next dev`));
    });
    socket.on('error', (error) => reject(new Error(`[playwright-elements/testids] cannot reach the next dev process for ${file} (${error.message}): restart next dev`)));
  });

const UNDER_NODE_MODULES = /[\\/]node_modules[\\/]/;

/** A module of the project that the adapter's own rules read under its own name. */
const isProjectModule = (path: string): boolean =>
  MODULE_EXTENSIONS.some((extension) => path.endsWith(`.${extension}`)) && !UNDER_NODE_MODULES.test(path);

const isFile = (path: string): boolean => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

/**
 * The file Turbopack named a module from (`as: '*.js'` on a rule, or `turbopackAs` on an import,
 * makes `ids.ts` the module `ids.ts.js`, or `ids.ts.gen.js`): a path that names no file, made of
 * a file's path and more extensions.
 */
const renamedFrom = (path: string): string | undefined => {
  if (existsSync(path)) return undefined;
  for (let stem = path; extname(stem) !== ''; ) {
    stem = stem.slice(0, -extname(stem).length);
    if (isFile(stem)) return stem;
  }
  return undefined;
};

function testIdsLoader(this: LoaderContext, source: string, inputMap?: unknown): void {
  const done = this.async();
  const options = this.getOptions();
  const file = pathKey(this.resourcePath);
  if (options.kind === 'flag') {
    // The lane flag of this package, swapped for the constant the lane decided:
    // a browser bundle has no `process.env` to read it from.
    if (!file.endsWith('/lib/flag.js') || !isOwnPackageFile(file)) return done(null, source, inputMap);
    return done(null, readFileSync(flagVariant(file, options.strip), 'utf8'));
  }
  // This package's own modules (a workspace link puts them outside node_modules).
  if (isOwnPackageFile(file)) return done(null, source, inputMap);
  // The option may name the module without its extension, as an import names it.
  const isRegistry = (key: string): boolean => key === options.registry || key === `${options.registry}.ts` || key === `${options.registry}.tsx`;
  const renamed = renamedFrom(this.resourcePath);
  if (isRegistry(file) || (renamed !== undefined && isRegistry(pathKey(renamed)))) return done(failure([registryBundled(file)]));
  // Under a new name a module is read again (what the adapter wrote first would be opaque spreads), or read first by another loader.
  if (renamed !== undefined && isProjectModule(renamed)) {
    return done(
      new Error(
        `[playwright-elements/testids] ${file} is ${renamed} named anew by Turbopack (a rule's \`as\`, or \`turbopackAs\` on an import): withTestIds reads each module of the project once, under its own name, as it is on disk. Remove the rename`,
      ),
    );
  }
  const cached = readTransformCache(options.cache)?.files[file];
  if (cached && cached.hash === hashText(source)) {
    if (cached.code === undefined) return done(null, source, inputMap);
    return done(null, cached.code, cached.map ?? undefined);
  }
  // Unless the startup analysis read it, passed through unjudged, as the analysis passes it: Next.js's own templates and `transpilePackages` are not foreign to Turbopack.
  if (!cached && UNDER_NODE_MODULES.test(file)) return done(null, source, inputMap);
  if (options.server) {
    askDevProcess(options.server, file, source).then(
      (result) => (result.errors.length ? done(failure(result.errors)) : done(null, result.code ?? source, result.code === null ? inputMap : result.map ?? undefined)),
      (error: Error) => done(error),
    );
    return;
  }
  if (cached) {
    return done(
      new Error(
        `[playwright-elements/testids] ${file} is not the text withTestIds analysed: it changed during the build, or a loader before this one rewrote it. Keep this loader first and build again`,
      ),
    );
  }
  void (async () => {
    const { loadTypescript } = await import('../cli/tsload');
    const { transformModule } = await import('./transform');
    const result = transformModule(await loadTypescript(), file, source, options.strip, undefined, options.forwarding);
    if (result.errors.length) return done(failure(result.errors));
    return result.code === null ? done(null, source, inputMap) : done(null, result.code, result.map ?? undefined);
  })().catch((error: Error) => done(error));
}

export = testIdsLoader;
