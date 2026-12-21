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
import { readFileSync } from 'node:fs';
import { registryBundled, type Diagnostic } from '../cli/diagnostics';
import { flagVariant, isOwnPackageFile, pathKey } from '../vite/paths';
import { hashText, readJson, readTransformCache, type DevServerAddress, type LoaderOptions } from './cache';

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

const askDevProcess = (addressFile: string, file: string, code: string): Promise<DevResponse> =>
  new Promise((resolve, reject) => {
    const address = readJson<DevServerAddress>(addressFile);
    if (!address) {
      reject(new Error(`[playwright-elements/testids] ${file} changed after next dev started, and the process that re-analyses it left no address in ${addressFile}: restart next dev`));
      return;
    }
    let data = '';
    const socket = connect(address.port, '127.0.0.1', () => socket.end(`${address.token}\n${JSON.stringify({ file, code })}`));
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      data += chunk;
    });
    socket.on('end', () => {
      try {
        resolve(JSON.parse(data) as DevResponse);
      } catch {
        reject(new Error(`[playwright-elements/testids] the next dev process answered ${JSON.stringify(data.slice(0, 200))} for ${file}: restart next dev`));
      }
    });
    socket.on('error', (error) => reject(new Error(`[playwright-elements/testids] cannot reach the next dev process for ${file} (${error.message}): restart next dev`)));
  });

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
  if (file === options.registry) return done(failure([registryBundled(file)]));
  const cached = readTransformCache(options.cache)?.files[file];
  if (cached && cached.hash === hashText(source)) {
    if (cached.refused) return done(failure([cached.refused]));
    if (cached.code === undefined) return done(null, source, inputMap);
    return done(null, cached.code, cached.map ?? undefined);
  }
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
    const result = transformModule(await loadTypescript(), file, source, options.strip, undefined, options.registry);
    const errors = [...result.errors, ...(result.refused ? [result.refused] : [])];
    if (errors.length) return done(failure(errors));
    return result.code === null ? done(null, source, inputMap) : done(null, result.code, result.map ?? undefined);
  })().catch((error: Error) => done(error));
}

export = testIdsLoader;
