/**
 * Shared fixture helper for CLI tests: creates a temp TS project whose
 * node_modules contains ONLY this package (symlinked) and its own dev
 * dependency typescript — nothing else from the repo and nothing from any
 * external sample project. Tests stay fully self-contained.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export const BIN = resolve(__dirname, '../lib/cli/generate-registry.js');
const PKG_ROOT = resolve(__dirname, '..');
const REPO_TYPESCRIPT = resolve(__dirname, '../../../node_modules/typescript');

export interface JsonResult {
  readonly status: number;
  readonly diagnostics: { code: string; message: string; location?: string; related?: string }[];
  readonly stdout: string;
  readonly stderr: string;
}

export interface Fixture {
  readonly cwd: string;
  write(file: string, content: string): void;
  read(file: string): string;
  exists(file: string): boolean;
  mtime(file: string): number;
  run(...args: string[]): { status: number; stdout: string; stderr: string };
  runJson(...args: string[]): JsonResult;
  cleanup(): void;
}

export function makeFixture(files: Record<string, string> = {}, opts: { tsconfig?: object | false } = {}): Fixture {
  const cwd = mkdtempSync(join(tmpdir(), 'pe-testids-cli-'));
  const doomed: string[] = [cwd];
  const write = (file: string, content: string): void => {
    const full = join(cwd, file);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  };
  if (opts.tsconfig !== false) {
    write('tsconfig.json', JSON.stringify(opts.tsconfig ?? {
      compilerOptions: { jsx: 'react-jsx', module: 'esnext', moduleResolution: 'bundler', strict: true, skipLibCheck: true },
      include: ['src'],
    }));
  }
  for (const [file, content] of Object.entries(files)) write(file, content);
  // Minimal, self-contained node_modules: this package + its devDep typescript.
  const nm = join(cwd, 'node_modules');
  mkdirSync(join(nm, '@playwright-elements'), { recursive: true });
  symlinkSync(PKG_ROOT, join(nm, '@playwright-elements/testids'), 'dir');
  if (existsSync(REPO_TYPESCRIPT)) symlinkSync(REPO_TYPESCRIPT, join(nm, 'typescript'), 'dir');

  const run = (...args: string[]) => {
    const result = spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8' });
    if (result.error) throw result.error;
    return { status: result.status ?? -1, stdout: result.stdout, stderr: result.stderr };
  };
  const runJson = (...args: string[]): JsonResult => {
    const result = run(...args, '--format', 'json');
    let diagnostics: { code: string; message: string; location?: string; related?: string }[] = [];
    try {
      diagnostics = JSON.parse(result.stderr);
    } catch {
      // leave empty
    }
    // The raw streams travel with the parsed diagnostics: an exit code the
    // contract does not explain can only be read from what the CLI printed.
    return { status: result.status, diagnostics, stdout: result.stdout, stderr: result.stderr };
  };
  return {
    cwd,
    write,
    read: (file) => readFileSync(join(cwd, file), 'utf8'),
    exists: (file) => existsSync(join(cwd, file)),
    mtime: (file) => statSync(join(cwd, file)).mtimeMs,
    run,
    runJson,
    cleanup: () => { for (const dir of doomed.splice(0)) rmSync(dir, { recursive: true, force: true }); },
  };
}

export const OUT = 'src/testIds/registry.generated.ts';

export const BASIC_TESTIDS = `import { defineTestId } from '@playwright-elements/testids'
export const heroId = defineTestId('weather.hero', { type: 'factory' })
export const locationId = defineTestId('weather.locationName')
`;

export { linkSync };
