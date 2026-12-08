/**
 * Manifest-driven harness for the strict-build lanes.
 *
 * A fixture is a directory under `fixtures/` holding the scenario sources plus
 * `expect.json`. The harness builds it twice - production (`vite build`) and the
 * E2E lane (`PE_TESTIDS=on vite build`) - serves both, and checks the contract
 * from the manifest. The oracle is behavioural: the same visible text and no
 * page errors in both lanes, zero test attributes in production, exact
 * attributes in the E2E lane.
 *
 * `status: "known-defect"` marks a fixture whose expected contract is not met
 * yet. The spec calls `test.fail()` for it, so the suite stays green while the
 * defect exists and turns red the moment it is fixed - the manifest then has to
 * be flipped to `status: "fixed"`. A skip would hide the defect; this does not.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { BIN } from './cli-fixture';

/** What a lane is allowed to do. `ok-or-error` encodes "reject, or keep behaviour". */
export type BuildExpectation =
  | { readonly build: 'ok' }
  | { readonly build: 'error'; readonly codes: readonly string[] }
  | { readonly build: 'ok-or-error'; readonly codes?: readonly string[] };

export interface Manifest {
  readonly title: string;
  readonly status?: 'fixed' | 'known-defect';
  readonly defect?: string;
  readonly reason?: string;
  readonly expect: {
    readonly prod: BuildExpectation;
    readonly e2e?: BuildExpectation;
    /** selector -> visible text, asserted in BOTH lanes (parity oracle). */
    readonly text?: Readonly<Record<string, string>>;
    /** selector -> expected E2E attribute value; production must have none. */
    readonly attributes?: Readonly<Record<string, string>>;
    /** marker that must not appear in the production artifact. */
    readonly forbiddenInProd?: readonly string[];
    /**
     * marker that must appear in the production artifact - the public surface of
     * a library entry, which a strict build must never strip.
     */
    readonly requiredInProd?: readonly string[];
    /**
     * `dom` (default) serves both lanes and checks the rendered page; `build`
     * checks artifacts only, for a fixture without an HTML entry (Vite lib mode).
     */
    readonly oracle?: 'dom' | 'build';
    /**
     * Fixture-relative modules that must not be in the production bundle graph.
     * A module can be bundled with every identifier inlined away, so artifact
     * text cannot prove it left; the fixture's `module-graph-probe` writes the
     * ids Vite really built, and this list is checked against them.
     */
    readonly absentFromGraph?: readonly string[];
    /**
     * selector -> { attribute: value }, asserted identically in BOTH lanes.
     * This is how ordinary React attributes (class, aria-*, ref-written data
     * attributes) prove they survived stripping unchanged.
     */
    readonly parity?: Readonly<Record<string, Readonly<Record<string, string>>>>;
    /** Interactions performed before the DOM is read, in both lanes. */
    readonly actions?: readonly { readonly click: string }[];
    /**
     * Fragments the E2E lane is EXPECTED to raise. A stamp that captures a key
     * it cannot prove initialized throws in the lane that keeps it while
     * production strips the stamp and renders - the mismatch strict mode
     * refuses. Declaring the fragment keeps that hazard observable: the fixture
     * fails the moment the E2E lane stops throwing.
     */
    readonly e2eErrors?: readonly string[];
  };
}

const FIXTURES = join(__dirname, 'fixtures');

export const loadManifests = (): { name: string; manifest: Manifest }[] => {
  const found: { name: string; manifest: Manifest }[] = [];
  for (const entry of readdirSync(FIXTURES, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = join(FIXTURES, entry.name, 'expect.json');
    if (!existsSync(file)) continue;
    found.push({ name: entry.name, manifest: JSON.parse(readFileSync(file, 'utf8')) as Manifest });
  }
  return found.sort((a, b) => (a.name < b.name ? -1 : 1));
};

const writeIfAbsent = (dir: string, file: string, content: string): void => {
  const full = join(dir, file);
  if (existsSync(full)) return;
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
};

/**
 * Minimal real-app scaffolding. A fixture overrides any file simply by shipping
 * it, so scenarios stay limited to the sources that matter.
 */
export const scaffold = (dir: string): void => {
  writeIfAbsent(
    dir,
    'index.html',
    '<!doctype html>\n<html>\n  <head><meta charset="utf-8" /><title>fixture</title></head>\n  <body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body>\n</html>\n',
  );
  writeIfAbsent(
    dir,
    'tsconfig.json',
    `${JSON.stringify(
      {
        compilerOptions: {
          target: 'ES2022',
          lib: ['ES2022', 'DOM', 'DOM.Iterable'],
          module: 'ESNext',
          moduleResolution: 'bundler',
          jsx: 'react-jsx',
          strict: true,
          skipLibCheck: true,
          noEmit: true,
        },
        include: ['src'],
      },
      null,
      2,
    )}\n`,
  );
  writeIfAbsent(
    dir,
    'vite.config.ts',
    "import { defineConfig } from 'vite';\nimport react from '@vitejs/plugin-react';\nimport { testIdsPlugin } from '@playwright-elements/testids/vite';\n\nexport default defineConfig({\n  plugins: [testIdsPlugin({ strip: 'strict' }), react()],\n  build: { sourcemap: true },\n});\n",
  );
  writeIfAbsent(
    dir,
    'src/main.tsx',
    "import { createRoot } from 'react-dom/client';\nimport App from './App';\n\ncreateRoot(document.getElementById('root')!).render(<App />);\n",
  );
};

/** Runs the real CLI in the fixture: declarations -> registry. */
export const generate = (dir: string): void => {
  // A solution-style tsconfig (references only) has no sources of its own; the
  // fixture declares its app config explicitly, as a monorepo would.
  const args = existsSync(join(dir, 'tsconfig.app.json'))
    ? ['generate', '--project', 'tsconfig.app.json']
    : ['generate'];
  const result = spawnSync(process.execPath, [BIN, ...args], { cwd: dir, encoding: 'utf8', timeout: 60_000 });
  if (result.status !== 0) {
    throw new Error(
      `generate-registry failed (exit ${result.status}) in ${dir}:\n${(result.stderr ?? '') + (result.stdout ?? '')}`,
    );
  }
};

/**
 * Builds one lane. Inherited PE_TESTIDS / NODE_ENV are cleared first: a lane
 * must be decided by the manifest, not by the developer's shell.
 */
export const buildLane = (
  dir: string,
  outDir: string,
  lane: { readonly PE_TESTIDS?: string; readonly env?: Record<string, string> },
): { status: number; output: string } => {
  const env: NodeJS.ProcessEnv = { ...process.env, ...lane.env };
  delete env.PE_TESTIDS;
  delete env.NODE_ENV;
  if (lane.PE_TESTIDS) env.PE_TESTIDS = lane.PE_TESTIDS;
  const result = spawnSync(
    process.execPath,
    [join(dir, 'node_modules/vite/bin/vite.js'), 'build', '--outDir', outDir, '--emptyOutDir'],
    { cwd: dir, encoding: 'utf8', env, timeout: 120_000 },
  );
  const spawnFailure = result.error ? `\nspawn failed: ${result.error.message}` : '';
  return { status: result.status ?? -1, output: (result.stderr ?? '') + (result.stdout ?? '') + spawnFailure };
};

/** Concatenated text of every artifact in a lane's output directory. */
export const distText = (dir: string, outDir: string): string => {
  const parts: string[] = [];
  const root = join(dir, outDir);
  const walk = (d: string): void => {
    if (!existsSync(d)) return;
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const full = join(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else parts.push(readFileSync(full, 'utf8'));
    }
  };
  walk(root);
  return parts.join('\n');
};

/** A build error must name the diagnostic code and point at the source (a module or an HTML entry). */
export const namesDiagnostic = (output: string, codes: readonly string[]): boolean =>
  codes.some((code) => output.includes(code)) && /[\w./-]+\.(?:tsx?|jsx?|mts|cts|html?):\d+:\d+/.test(output);
