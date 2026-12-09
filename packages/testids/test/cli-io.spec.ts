import { test, expect } from '@playwright/test';
import { linkSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeFixture, BASIC_TESTIDS, OUT, type Fixture } from './cli-fixture';

const fixtures: Fixture[] = [];
function fixture(files: Record<string, string> = {}): Fixture {
  const f = makeFixture(files);
  fixtures.push(f);
  return f;
}

test.afterEach(() => {
  for (const f of fixtures.splice(0)) f.cleanup();
});

test.describe('generate-registry: safe output writing', () => {
  test('existing output without generator header is refused and left untouched', () => {
    const f = fixture({ 'src/a.testids.ts': BASIC_TESTIDS });
    f.write(OUT, 'manual content\n');
    const result = f.run('generate');
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('[UNOWNED_OUTPUT]');
    expect(f.read(OUT)).toBe('manual content\n');
  });

  test('output hardlinked to an input file is refused', () => {
    const f = fixture({ 'src/a.testids.ts': BASIC_TESTIDS });
    linkSync(join(f.cwd, 'src/a.testids.ts'), join(f.cwd, 'src/copy.ts'));
    const result = f.run('generate', '--out', 'src/copy.ts');
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('[UNSAFE_OUTPUT]');
  });

  test('output through a symlinked parent outside the root is refused', () => {
    const f = fixture({ 'src/a.testids.ts': BASIC_TESTIDS });
    symlinkSync(tmpdir(), join(f.cwd, 'outside'), 'dir');
    const result = f.run('generate', '--out', 'outside/registry.ts');
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('[PATH_OUTSIDE_ROOT]');
  });

  test('an active lock yields exit 3 and keeps the last artifact', () => {
    const f = fixture({ 'src/a.testids.ts': BASIC_TESTIDS });
    expect(f.run('generate').status).toBe(0);
    const before = f.read(OUT);
    f.write('src/b.testids.ts', `import { defineTestId } from '@playwright-elements/testids'\nexport const extra = defineTestId('extra.one')\n`);
    writeFileSync(join(f.cwd, OUT + '.lock'), '12345\n');
    const result = f.run('generate');
    expect(result.status).toBe(3);
    expect(result.stderr).toContain('[OUTPUT_LOCKED]');
    expect(f.read(OUT)).toBe(before);
  });

  test('failed validation leaves the previous artifact intact', () => {
    const f = fixture({ 'src/a.testids.ts': BASIC_TESTIDS });
    expect(f.run('generate').status).toBe(0);
    const before = f.read(OUT);
    f.write('src/b.testids.ts', `import { defineTestId } from '@playwright-elements/testids'\nexport const dup = defineTestId('weather.hero', { type: 'factory' })\n`);
    const result = f.run('generate');
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('[DUPLICATE_PATH]');
    expect(f.read(OUT)).toBe(before);
    expect(f.exists(OUT + '.lock')).toBe(false);
  });

  test('check is read-only: no lock file is left behind', () => {
    const f = fixture({ 'src/a.testids.ts': BASIC_TESTIDS });
    expect(f.run('generate').status).toBe(0);
    expect(f.run('check').status).toBe(0);
    expect(f.exists(OUT + '.lock')).toBe(false);
    expect(f.exists(OUT + '.' + process.pid + '.tmp')).toBe(false);
  });

  test('generate creates parent directories for a nested --out', () => {
    const f = fixture({ 'src/a.testids.ts': BASIC_TESTIDS });
    const result = f.run('generate', '--out', 'src/deep/nested/registry.ts');
    expect(result.status).toBe(0);
    expect(f.exists('src/deep/nested/registry.ts')).toBe(true);
    expect(f.run('check', '--out', 'src/deep/nested/registry.ts').status).toBe(0);
  });
});
