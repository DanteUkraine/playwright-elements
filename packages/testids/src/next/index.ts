/**
 * The Next.js adapter (node-only): `withTestIds(nextConfig, options)`.
 *
 * Next.js is a framework, but this file imports none of it: the config it
 * extends and the bundler hooks it fills in are typed structurally, exactly as
 * the Vite and esbuild adapters type theirs, so the package declares no `next`
 * dependency and works with whichever Next.js the project builds with.
 *
 * What it guarantees, in the same words as the README:
 *
 * - `next build` and `next dev` analyse the whole project when the config is
 *   evaluated (path grammar, duplicate sites, `stampId` calls, hand-written DOM
 *   writes, forwarding entries) and fail with `file:line:col` before Next.js
 *   compiles a module;
 * - every module is rewritten with the shared transform, by Turbopack
 *   (`turbopack.rules`) or webpack (`webpack`), whichever the build runs: the
 *   stamp is removed in a stripping build and rewritten to `stampProps(...)` in
 *   a keeping one;
 * - the package's lane flag is swapped for the lane's constant in the server
 *   and the browser bundle alike, so `omitTestIdAttribute` decides as the build
 *   did (the package is added to `transpilePackages`, or a server bundle would
 *   load it from `node_modules` and read the flag from the runtime environment);
 * - a build that bundles the generated registry is refused when the bundler
 *   hands it to the loader, so an import the compiler erases never fails one;
 *   Next.js's import trace names the module that brought it in.
 *
 * The analysis runs once: Next.js runs loaders in a pool of worker processes,
 * and a TypeScript program in each would multiply its memory by the pool. The
 * result of every module is cached under the dist directory and the loader
 * applies it. In `next dev`, the process that evaluated the config keeps the
 * program and re-analyses a module that changed, so an edit is held to the same
 * rules as the build.
 */

import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { sortedDiagnostics, type Diagnostic } from '../cli/diagnostics';
import { parseForwardEntries, type ForwardEntry } from '../cli/forward';
import { resolveProject } from '../cli/scan';
import { loadTypescript, type Ts } from '../cli/tsload';
import { pathKey } from '../vite/paths';
import { analyzeMacroProject, formatDiagnostics, type ProjectAnalysis } from '../vite/project';
import { MODULE_EXTENSIONS, hashText, readJson, writeJsonAtomic, type CachedModule, type DevServerAddress, type LoaderOptions, type TransformCache } from './cache';
import { createDevProject } from './dev';
import { transformModule } from './transform';

/** Options for {@link withTestIds}. */
export interface NextTestIdsOptions {
  /**
   * The lane, when the build knows it better than the environment does.
   * Precedence: `lane`, then `PE_TESTIDS`, then the command (`next dev` keeps,
   * `next build` strips) - the order the Vite and esbuild adapters use.
   */
  readonly lane?: 'strip' | 'keep';
  /** Path of the generated module, relative to the project root, so a build that bundles it is refused. */
  readonly registry?: string;
  /** Components that pass a stamp on to the one element they render, as `<module>#<export>`. */
  readonly forward?: readonly string[];
  /**
   * The project directory (default: the working directory). `next build <dir>`
   * does not change into `<dir>`, so a build started elsewhere passes it:
   * `withTestIds(config, { root: import.meta.dirname })`.
   */
  readonly root?: string;
}

/**
 * The slice of a Next.js config this adapter reads and extends. No index
 * signatures: Next.js types its config with interfaces, and an interface is not
 * assignable to a type that has one.
 */
export interface NextConfigLike {
  distDir?: string;
  transpilePackages?: string[];
  turbopack?: { rules?: Record<string, unknown> };
  webpack?: ((config: WebpackConfigLike, context: never) => WebpackConfigLike) | null;
}

/** The slice of a webpack config the adapter adds its rules to. */
export interface WebpackConfigLike {
  module?: { rules?: unknown[] };
}

export interface NextConfigContext {
  defaultConfig?: unknown;
}

/** What `next.config.*` exports: a config, or the function Next.js calls for one. */
export type NextConfigInput<C extends NextConfigLike> = C | ((phase: string, context: NextConfigContext) => C | Promise<C>);

const LOCKFILES = ['package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb'];

/** The hash of every lockfile from the project up to the file system root: an install changes the dependency types the analysis read. */
const lockfilesOf = (start: string): string => {
  const found: string[] = [];
  for (let dir = start; ; dir = dirname(dir)) {
    found.push(...LOCKFILES.map((name) => join(dir, name)).filter((file) => existsSync(file)));
    if (dirname(dir) === dir) break;
  }
  return hashText(found.map((file) => `${file}\0${readFileSync(file, 'latin1')}`).join('\0'));
};

const PHASE_DEV = 'phase-development-server';
const BUILD_MARK = 'PE_TESTIDS_NEXT_BUILD';
const PHASE_BUILD = 'phase-production-build';
const PACKAGE = '@playwright-elements/testids';
const LOADER = join(__dirname, 'loader.js');
const DEFAULT_REGISTRY = 'src/testIds/registry.generated.ts';
const MODULE_GLOBS = MODULE_EXTENSIONS.map((extension) => `*.${extension}`);
const MODULE_TEST = /\.[cm]?[jt]sx?$/;
const FOREIGN = /[\\/]node_modules[\\/]/;
/** Any `lib/flag.js`: the loader keeps only this package's, by its manifest, wherever it is installed. */
const FLAG_PATH = /[\\/]lib[\\/]flag\.js$/;

const packageVersion = (): string => {
  try {
    return (JSON.parse(readFileSync(join(__dirname, '../../package.json'), 'utf8')) as { version?: string }).version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
};

const stripLane = (options: NextTestIdsOptions, dev: boolean): boolean => {
  if (options.lane !== undefined) return options.lane === 'strip';
  if (process.env.PE_TESTIDS === 'off') return true;
  if (process.env.PE_TESTIDS === 'on') return false;
  return !dev;
};

const failed = (diagnostics: readonly Diagnostic[]): Error =>
  new Error(`[playwright-elements/testids] macro build failed:\n${formatDiagnostics(sortedDiagnostics(diagnostics))}`);

interface Prepared {
  readonly options: LoaderOptions & { kind: 'module' };
}

/**
 * One dev server per address file in this process, whoever evaluates the
 * config, with the configuration it was started for: everything its closure
 * holds. A config evaluated again with other options gets a server of its own,
 * and the one it replaces closes once the new one has written the address.
 */
const servers = new Map<string, { readonly config: string; readonly started: Promise<() => void> }>();
/** A module's text and path, JSON-encoded: far above any source file, far below what exhausts the process. */
const MAX_REQUEST_CHARS = 64 * 1024 * 1024;
/** Far above what judging one edited module takes: a loader that waits longer is waiting on a stuck process. */
const ANSWER_WITHIN_MS = 120_000;

/** Starts the dev process's re-analysis server, writes its address where loaders look, and resolves to its close. */
const serveEdits = (
  ts: Ts,
  root: string,
  registry: string,
  forward: readonly ForwardEntry[],
  skip: (file: string) => boolean,
  strip: boolean,
  addressFile: string,
  seed: ProjectAnalysis | undefined,
): Promise<() => void> => {
  const project = createDevProject(ts, root, registry, forward, skip, seed);
  const handle = (file: string, code: string): { code: string | null; map: unknown; errors: Diagnostic[] } => {
    const judged = project.judge(file, code);
    const result = transformModule(ts, file, code, strip, judged.entry, forward.length > 0);
    const errors = new Map<string, Diagnostic>();
    for (const diagnostic of [...judged.diagnostics, ...result.errors]) {
      errors.set(`${diagnostic.code}|${diagnostic.location}|${diagnostic.message}`, diagnostic);
    }
    return { code: result.code, map: result.map, errors: [...errors.values()] };
  };
  const token = randomBytes(16).toString('hex');
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    // The first line is the token: anything else is closed before it is read further.
    let data = '';
    let admitted = false;
    socket.setEncoding('utf8');
    // A request queued behind others is not read while they are judged: it is kept as long as its loader waits.
    socket.setTimeout(ANSWER_WITHIN_MS, () => socket.destroy());
    socket.on('data', (chunk: string) => {
      data += chunk;
      if (!admitted) {
        const newline = data.indexOf('\n');
        if (newline === -1 ? data.length > token.length : data.slice(0, newline) !== token) return void socket.destroy();
        if (newline === -1) return;
        admitted = true;
        data = data.slice(newline + 1);
      }
      if (data.length > MAX_REQUEST_CHARS) socket.destroy();
    });
    socket.on('end', () => {
      if (!admitted) return void socket.destroy();
      let response: unknown;
      try {
        const request = JSON.parse(data) as { file?: string; code?: string };
        if (typeof request.file !== 'string' || typeof request.code !== 'string') {
          socket.destroy();
          return;
        }
        response = handle(pathKey(request.file), request.code);
      } catch (error) {
        response = { code: null, map: null, errors: [{ code: 'IO', message: error instanceof Error ? error.message : String(error) }] };
      }
      socket.end(JSON.stringify(response));
    });
    socket.on('error', () => socket.destroy());
  });
  // The dev server owns the process lifetime; this one must never keep it alive.
  server.unref();
  return new Promise<() => void>((ready, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      try {
        const { port } = server.address() as { port: number };
        // Only this user may read the token.
        writeJsonAtomic(addressFile, { port, token, answerWithinMs: ANSWER_WITHIN_MS } satisfies DevServerAddress, 0o600);
        ready(() => server.close());
      } catch (error) {
        server.close();
        reject(error);
      }
    });
  });
};

const prepare = async (
  root: string,
  cacheDir: string,
  strip: boolean,
  dev: boolean,
  options: NextTestIdsOptions,
  forward: readonly ForwardEntry[],
): Promise<Prepared> => {
  const ts = await loadTypescript();
  const option = resolvePath(root, options.registry ?? DEFAULT_REGISTRY);
  // An option may omit the extension, as an import does: key the module that exists, through its real path.
  const registry = pathKey([option, `${option}.ts`, `${option}.tsx`].find((file) => existsSync(file) && statSync(file).isFile()) ?? option);
  // What Next.js writes under its dist directory (route types) is no source.
  const generated = `${pathKey(dirname(cacheDir), '..')}/`;
  const skip = (file: string): boolean => pathKey(file).startsWith(generated);
  const lane = strip ? 'strip' : 'keep';
  const cacheFile = join(cacheDir, `${lane}.json`);
  const forwarding = forward.length > 0;
  // Next.js evaluates the config in more than one process of one build, each
  // forked from the first: they inherit its mark and reuse its analysis. A new
  // build analyses again, since the analysis also read what no key here names
  // (tsconfig options, dependency types, the compiler).
  const build = (process.env[BUILD_MARK] ||= randomUUID());
  const spec = resolveProject(ts, root, undefined, registry);
  const key = hashText(
    JSON.stringify({
      version: packageVersion(),
      strip,
      registry,
      forward: forward.map((entry) => entry.spelled),
      files: spec.files.filter((file) => !skip(file)).map((file) => [pathKey(file), hashText(readFileSync(file, 'utf8'))]).sort(),
      // What else the analysis read, for a process that builds twice under one mark:
      // the lockfiles pin installed dependencies, the compiler among them.
      options: spec.projects.map((sub) => [sub.tsconfig ?? sub.root, sub.options]),
      lockfiles: lockfilesOf(spec.root),
    }),
  );
  let analysis: ProjectAnalysis | undefined;
  const cached = readJson<TransformCache>(cacheFile);
  if (cached?.build !== build || cached.key !== key) {
    analysis = analyzeMacroProject(ts, root, registry, forward, skip);
    if (analysis.diagnostics.length) throw failed(analysis.diagnostics);
    const files: Record<string, CachedModule> = {};
    for (const [file, entry] of analysis.modules) {
      const result = transformModule(ts, file, entry.sourceFile.text, strip, entry, forwarding);
      if (result.errors.length) throw failed(result.errors);
      files[file] = {
        hash: hashText(entry.sourceFile.text),
        ...(result.code === null ? {} : { code: result.code, map: result.map ?? undefined }),
      };
    }
    writeJsonAtomic(cacheFile, { version: 1, build, key, files } satisfies TransformCache);
  }
  if (!dev) return { options: { kind: 'module', strip, cache: cacheFile, registry, forwarding, version: packageVersion() } };
  const addressFile = join(cacheDir, `${lane}.server.json`);
  const config = JSON.stringify({ root, registry, strip, forward: forward.map((entry) => entry.spelled) });
  const running = servers.get(addressFile);
  if (running?.config !== config) {
    const started = serveEdits(ts, root, registry, forward, skip, strip, addressFile, analysis);
    const retire = (): void => void running?.started.then((close) => close(), () => undefined);
    started.then(retire, () => {
      retire();
      // A server that failed to start is tried again by the next evaluation.
      if (servers.get(addressFile)?.started === started) servers.delete(addressFile);
    });
    servers.set(addressFile, { config, started });
  }
  await servers.get(addressFile)!.started;
  return { options: { kind: 'module', strip, cache: cacheFile, registry, forwarding, server: addressFile, version: packageVersion() } };
};

/**
 * webpack names a module by its loaders, and an options object enters that name
 * only through `ident`: without the lane in it, the persistent cache Next.js
 * keeps between builds served a stripping build the modules a keeping one made,
 * and without the version, an upgrade would be served what the last one wrote.
 */
const identOf = (options: LoaderOptions): string =>
  `playwright-elements-testids@${packageVersion()}-${hashText(JSON.stringify(options)).slice(0, 16)}`;

const isLoaderSpec = (value: unknown): boolean =>
  typeof value === 'string' || (typeof value === 'object' && value !== null && 'loader' in value);

/** A `turbopack.rules` value as a list of rules; a bare loader list is the legacy form of one rule. */
const asRules = (value: unknown): unknown[] => {
  if (!Array.isArray(value)) return [value];
  return value.length > 0 && value.every(isLoaderSpec) ? [{ loaders: value }] : value;
};

const extend = (base: NextConfigLike, options: LoaderOptions & { kind: 'module' }): NextConfigLike => {
  const flag: LoaderOptions = { kind: 'flag', strip: options.strip, version: options.version };
  const moduleRule = { condition: { not: 'foreign' }, loaders: [{ loader: LOADER, options }] };
  const flagRule = { condition: { path: FLAG_PATH }, loaders: [{ loader: LOADER, options: flag }] };
  const existing = base.turbopack?.rules ?? {};
  // Ours first, so the loader reads the module as it is on disk: the analysed text.
  const rules: Record<string, unknown> = {};
  for (const glob of MODULE_GLOBS) {
    const mine = glob === '*.js' ? [moduleRule, flagRule] : [moduleRule];
    rules[glob] = glob in existing ? [...mine, ...asRules(existing[glob])] : mine;
  }
  for (const [glob, rule] of Object.entries(existing)) if (!(glob in rules)) rules[glob] = rule;
  const userWebpack = base.webpack;
  return {
    ...base,
    transpilePackages: [...new Set([...(base.transpilePackages ?? []), PACKAGE])],
    turbopack: { ...base.turbopack, rules },
    webpack: (config: WebpackConfigLike, context: never): WebpackConfigLike => {
      const resolved = typeof userWebpack === 'function' ? userWebpack(config, context) : config;
      const module = (resolved.module ??= {});
      // webpack runs the pre-loaders it matched from the last rule to the
      // first: appended, ours reads the module before any the project added.
      (module.rules ??= []).push(
        { test: MODULE_TEST, exclude: FOREIGN, enforce: 'pre', use: [{ loader: LOADER, options, ident: identOf(options) }] },
        { test: FLAG_PATH, enforce: 'pre', use: [{ loader: LOADER, options: flag, ident: identOf(flag) }] },
      );
      return resolved;
    },
  };
};

/**
 * Wraps a Next.js config. The result is the async config function Next.js
 * accepts in `next.config.*`:
 *
 * ```ts
 * export default withTestIds({ reactStrictMode: true }, { forward: ['next/link#default'] })
 * ```
 */
export function withTestIds<C extends NextConfigLike = NextConfigLike>(
  config: NextConfigInput<C> = {} as C,
  options: NextTestIdsOptions = {},
): (phase: string, context: NextConfigContext) => Promise<C & NextConfigLike> {
  const forward = parseForwardEntries(options.forward ?? []);
  if (forward.errors.length) throw new Error(`[playwright-elements/testids] ${forward.errors.join('; ')}`);
  return async (phase, context) => {
    const given = typeof config === 'function' ? await config(phase, context) : config;
    const base = given as C & NextConfigLike;
    // Only these two compile modules; `next start` and the rest only read the config.
    if (phase !== PHASE_DEV && phase !== PHASE_BUILD) return base;
    const dev = phase === PHASE_DEV;
    const strip = stripLane(options, dev);
    const root = pathKey(options.root ?? process.cwd());
    const cacheDir = join(root, base.distDir ?? '.next', 'cache', 'playwright-elements-testids');
    const { options: loaderOptions } = await prepare(root, cacheDir, strip, dev, options, forward.entries);
    return extend(base, loaderOptions) as C & NextConfigLike;
  };
}
