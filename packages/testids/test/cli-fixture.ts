/**
 * Shared fixture helper for CLI tests: creates a temp TS project with a
 * node_modules symlink to the repo's installed modules (so imports of
 * '@playwright-elements/testids' resolve for the analyzed program), and runs
 * the compiled generate-registry bin via node.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export const BIN = resolve(__dirname, '../lib/cli/generate-registry.js');
const REPO_NODE_MODULES = resolve(__dirname, '../../../node_modules');

export interface Fixture {
  readonly cwd: string;
  write(file: string, content: string): void;
  read(file: string): string;
  exists(file: string): boolean;
  mtime(file: string): number;
  run(...args: string[]): { status: number; stdout: string; stderr: string };
  runJson(...args: string[]): { status: number; diagnostics: { code: string; message: string; location?: string; related?: string }[] };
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
  // Make the workspace packages resolvable from the fixture project.
  if (!existsSync(join(cwd, 'node_modules'))) symlinkSync(REPO_NODE_MODULES, join(cwd, 'node_modules'), 'dir');

  const run = (...args: string[]) => {
    const result = spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8' });
    if (result.error) throw result.error;
    return { status: result.status ?? -1, stdout: result.stdout, stderr: result.stderr };
  };
  const runJson = (...args: string[]) => {
    const result = run(...args, '--format', 'json');
    let diagnostics: { code: string; message: string; location?: string; related?: string }[] = [];
    try {
      diagnostics = JSON.parse(result.stderr);
    } catch {
      // leave empty
    }
    return { status: result.status, diagnostics };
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
