/**
 * Diagnostic contract of `generate-registry`: every code the tool can emit has
 * a test here that produces it and asserts the exit code, the code and the
 * source coordinates. A code without a test is a documented gap in
 * `quality-baseline.json`, not an accepted behaviour.
 */

import { test, expect } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { makeFixture, BASIC_TESTIDS, type Fixture } from './cli-fixture';
import { compilerPathFor } from '../lib/cli/scan';

const PKG_ROOT = resolve(__dirname, '..');

const fixtures: Fixture[] = [];
function fixture(files: Record<string, string> = {}): Fixture {
  const f = makeFixture(files);
  fixtures.push(f);
  return f;
}
const doomed: string[] = [];

test.afterEach(() => {
  for (const f of fixtures.splice(0)) f.cleanup();
  for (const dir of doomed.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const codesOf = (diagnostics: readonly { code: string }[]): string[] => diagnostics.map((d) => d.code);

/**
 * Asserts the exit code and, on a mismatch, shows what the run printed. An exit
 * code outside the documented table is only diagnosable through the CLI's own
 * output, which the parsed diagnostics do not carry.
 */
const expectStatus = (result: { status: number; stderr: string }, expected: number): void => {
  expect(result.status, `generate-registry exited ${result.status}; stderr:\n${result.stderr.trim()}`).toBe(expected);
};

test.describe('generate-registry: argument diagnostics (exit 2, no artifact)', () => {
  test('ARGUMENTS: a non data-* attribute name is rejected before any work', () => {
    const f = fixture({ 'src/a.testids.ts': BASIC_TESTIDS });
    const result = f.runJson('generate', '--attribute', 'Test-Id');
    expectStatus(result, 2);
    expect(codesOf(result.diagnostics)).toEqual(['ARGUMENTS']);
    expect(result.diagnostics[0].message).toContain('data-*');
    expect(f.exists('src/testIds/registry.generated.ts')).toBe(false);
  });

  test('ARGUMENTS: migrate without --from names the required flag', () => {
    const f = fixture({ 'src/a.testids.ts': BASIC_TESTIDS });
    const result = f.runJson('migrate');
    expectStatus(result, 2);
    expect(codesOf(result.diagnostics)).toEqual(['ARGUMENTS']);
    expect(result.diagnostics[0].message).toContain('--from');
  });

  test('TSCONFIG: a missing project file is reported with the path it looked for', () => {
    const f = fixture({ 'src/a.testids.ts': BASIC_TESTIDS });
    const result = f.runJson('generate', '--project', 'nope.json');
    expectStatus(result, 2);
    expect(codesOf(result.diagnostics)).toEqual(['TSCONFIG']);
    expect(result.diagnostics[0].message).toContain('tsconfig not found');
    expect(result.diagnostics[0].location).toContain('nope.json');
  });

  test('TSCONFIG: a project file that is not JSON reports the parser message, not a stack trace', () => {
    const f = makeFixture({ 'tsconfig.json': '{ "compilerOptions": ', 'src/a.testids.ts': BASIC_TESTIDS }, { tsconfig: false });
    fixtures.push(f);
    const result = f.runJson('generate');
    expectStatus(result, 2);
    expect(codesOf(result.diagnostics)).toEqual(['TSCONFIG']);
    expect(result.diagnostics[0].location).toContain('tsconfig.json');
    expect(result.diagnostics[0].message).toBe('Expression expected.');
    expect(f.exists('src/testIds/registry.generated.ts')).toBe(false);
  });

  test('TSCONFIG: every rejected option is reported, not just the first', () => {
    const f = makeFixture(
      { 'src/a.testids.ts': BASIC_TESTIDS },
      { tsconfig: { compilerOptions: { target: 'nope', jsx: 'nope' }, include: ['src'] } },
    );
    const result = f.runJson('generate');
    expectStatus(result, 2);
    expect(codesOf(result.diagnostics)).toEqual(['TSCONFIG', 'TSCONFIG']);
    expect(result.diagnostics.map((entry) => entry.message).join('\n')).toContain("'--jsx'");
    expect(result.diagnostics.map((entry) => entry.message).join('\n')).toContain("'--target'");
    expect(f.exists('src/testIds/registry.generated.ts')).toBe(false);
  });

  test('NO_SOURCES: a project with nothing to scan says so instead of writing an empty registry', () => {
    // Only a test file: the fallback scan skips tests, so the project has no sources.
    const f = makeFixture({ 'src/a.test.ts': 'export const nothing = 1;\n' }, { tsconfig: false });
    fixtures.push(f);
    const result = f.runJson('generate');
    expectStatus(result, 2);
    expect(codesOf(result.diagnostics)).toEqual(['NO_SOURCES']);
    expect(f.exists('src/testIds/registry.generated.ts')).toBe(false);
  });

  test('SYNTAX: a parse error stops the run with file:line:col of the broken source', () => {
    const f = fixture({ 'src/a.testids.ts': 'export const hero = defineTestId(\n' });
    const result = f.runJson('generate');
    expectStatus(result, 2);
    expect(codesOf(result.diagnostics)).toContain('SYNTAX');
    expect(result.diagnostics[0].location).toMatch(/a\.testids\.ts:\d+:\d+/);
    expect(f.exists('src/testIds/registry.generated.ts')).toBe(false);
  });

  test('TYPESCRIPT_MISSING: the compiler is an optional peer, and its absence is actionable', () => {
    // The CLI resolves `typescript` from its own module path, so the only way
    // to exercise the missing-peer branch is a copy of the built package whose
    // ancestors carry no node_modules.
    const f = fixture({ 'src/a.testids.ts': BASIC_TESTIDS });
    const copy = mkdtempSync(join(tmpdir(), 'pe-testids-nodeps-'));
    doomed.push(copy);
    cpSync(join(PKG_ROOT, 'lib'), join(copy, 'lib'), { recursive: true });
    cpSync(join(PKG_ROOT, 'package.json'), join(copy, 'package.json'));
    const result = spawnSync(process.execPath, [join(copy, 'lib/cli/generate-registry.js'), 'generate', '--format', 'json'], {
      cwd: f.cwd,
      encoding: 'utf8',
      timeout: 60_000,
    });
    expectStatus(result, 2);
    const diagnostics = JSON.parse(result.stderr) as { code: string; message: string }[];
    expect(diagnostics.map((d) => d.code)).toEqual(['TYPESCRIPT_MISSING']);
    expect(diagnostics[0].message).toContain('npm install -D typescript');
  });

  test('TSCONFIG: a compiler that throws on the project file is still a project-file diagnostic', () => {
    // Some compiler builds throw instead of answering with a diagnostic for a
    // file they cannot read. The compiler is the seam, so the stub has to sit
    // where the CLI resolves `typescript`: a copy of the built package that
    // brings its own node_modules.
    const f = makeFixture({ 'tsconfig.json': '{ "compilerOptions": ', 'src/a.testids.ts': BASIC_TESTIDS }, { tsconfig: false });
    fixtures.push(f);
    const copy = mkdtempSync(join(tmpdir(), 'pe-testids-throwing-ts-'));
    doomed.push(copy);
    cpSync(join(PKG_ROOT, 'lib'), join(copy, 'lib'), { recursive: true });
    cpSync(join(PKG_ROOT, 'package.json'), join(copy, 'package.json'));
    const stub = join(copy, 'node_modules/typescript');
    mkdirSync(stub, { recursive: true });
    writeFileSync(join(stub, 'package.json'), JSON.stringify({ name: 'typescript', version: '0.0.0-stub', main: 'index.js' }));
    writeFileSync(
      join(stub, 'index.js'),
      'module.exports = { sys: { readFile: () => "" },' +
        ' readConfigFile() {' +
        '  if (process.env.STUB_SEAM === "parse") return { config: {} };' +
        '  throw new Error("the compiler could not read the project file");' +
        ' },' +
        ' parseJsonConfigFileContent() { throw new Error("the compiler could not parse the project file"); } };\n',
    );
    const seams: [string, string][] = [
      ['read', 'the compiler could not read the project file'],
      ['parse', 'the compiler could not parse the project file'],
    ];
    for (const [seam, message] of seams) {
      const result = spawnSync(process.execPath, [join(copy, 'lib/cli/generate-registry.js'), 'generate', '--format', 'json'], {
        cwd: f.cwd,
        encoding: 'utf8',
        env: { ...process.env, STUB_SEAM: seam },
        timeout: 60_000,
      });
      expectStatus(result, 2);
      const diagnostics = JSON.parse(result.stderr) as { code: string; message: string; location?: string }[];
      expect(diagnostics.map((d) => d.code), seam).toEqual(['TSCONFIG']);
      expect(diagnostics[0].location).toContain('tsconfig.json');
      expect(diagnostics[0].message, seam).toBe(message);
    }
    expect(f.exists('src/testIds/registry.generated.ts')).toBe(false);
  });

  test('TSCONFIG: the compiler receives the project path in the form it normalizes to', () => {
    // TypeScript normalizes the name of the config file it parses and asserts
    // that the name it was handed already matches. The assertion is reached only
    // when there are parse diagnostics to attach, so a native Windows path turns
    // a malformed project file into a `Debug Failure` instead of a message. The
    // stub records what the CLI handed over; only Windows can violate it.
    const f = makeFixture({ 'tsconfig.json': '{ "compilerOptions": ', 'src/a.testids.ts': BASIC_TESTIDS }, { tsconfig: false });
    fixtures.push(f);
    const copy = mkdtempSync(join(tmpdir(), 'pe-testids-path-form-'));
    doomed.push(copy);
    cpSync(join(PKG_ROOT, 'lib'), join(copy, 'lib'), { recursive: true });
    cpSync(join(PKG_ROOT, 'package.json'), join(copy, 'package.json'));
    const stub = join(copy, 'node_modules/typescript');
    mkdirSync(stub, { recursive: true });
    writeFileSync(join(stub, 'package.json'), JSON.stringify({ name: 'typescript', version: '0.0.0-stub', main: 'index.js' }));
    writeFileSync(
      join(stub, 'index.js'),
      'const { dirname } = require("node:path");\n' +
        'module.exports = { sys: { readFile: () => "" },\n' +
        '  flattenDiagnosticMessageText: (text) => text,\n' +
        '  readConfigFile(fileName) { console.log(JSON.stringify({ fileName, base: dirname(fileName) })); return { config: {} }; },\n' +
        '  parseJsonConfigFileContent(_config, _sys, basePath) { console.log(JSON.stringify({ basePath }));\n' +
        '    return { errors: [{ messageText: "the project file was not read" }], fileNames: [] }; } };\n',
    );
    const result = spawnSync(process.execPath, [join(copy, 'lib/cli/generate-registry.js'), 'generate', '--format', 'json'], {
      cwd: f.cwd,
      encoding: 'utf8',
      timeout: 60_000,
    });
    expectStatus(result, 2);
    const [read, parsed] = result.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { fileName?: string; base?: string; basePath?: string });
    expect(read.fileName, result.stdout).not.toContain('\\');
    expect(read.fileName?.endsWith('/tsconfig.json'), read.fileName).toBe(true);
    expect(read.base, read.base).not.toContain('\\');
    expect(parsed.basePath, parsed.basePath).not.toContain('\\');
  });

  test('a backslash is a filename character on POSIX, a separator only on Windows', () => {
    // `generate-registry --project 'ts\config.json'` must find the file on macOS:
    // converting the backslash to a slash made the CLI open `ts/config.json` and
    // report TSCONFIG for a project that exists.
    const BS = String.fromCharCode(92);
    const name = `ts${BS}config.json`;
    expect(compilerPathFor(name, 'darwin')).toBe(name);
    expect(compilerPathFor(name, 'linux')).toBe(name);
    expect(compilerPathFor(name, 'win32')).toBe('ts/config.json');
    expect(compilerPathFor(`C:${BS}proj${BS}tsconfig.json`, 'win32')).toBe('C:/proj/tsconfig.json');
    if (process.platform === 'win32') {
      // Windows cannot create a file whose name contains a backslash; the unit
      // assertions above pin the win32 conversion.
      return;
    }
    const g = makeFixture({ 'src/a.testids.ts': BASIC_TESTIDS }, { tsconfig: false });
    fixtures.push(g);
    g.write(name, JSON.stringify({ compilerOptions: { strict: true }, include: ['src'] }));
    const result = g.run('generate', '--project', name);
    expect(result.status, `stderr: ${result.stderr}`).toBe(0);
    expect(g.exists('src/testIds/registry.generated.ts')).toBe(true);
  });
});

test.describe('generate-registry: declaration diagnostics (exit 2)', () => {
  // Every rule of the literal grammar is a diagnostic a consumer can hit by
  // accident, and the code they get back names the option, not the file. One
  // fixture per rule keeps the table cheap enough to be exhaustive.
  const grammar: [string, string, string, string][] = [
    ['a spread option', "defineTestId('app.hero', { ...shared })", 'DECLARATION_GRAMMAR', 'computed properties and spreads'],
    ['a computed key', "defineTestId('app.hero', { [sharedKey]: 'x' })", 'DECLARATION_GRAMMAR', 'computed properties and spreads'],
    ['a spread element in an array', "defineTestId('app.hero', { keySamples: [...samples] })", 'DECLARATION_GRAMMAR', 'spreads are not allowed'],
    ['a computed value', "defineTestId('app.hero', { note: compute() })", 'DECLARATION_GRAMMAR', 'only string literals'],
    ['a path that is not a literal', 'defineTestId(path)', 'DECLARATION_PATH', 'path must be a string literal'],
    ['a reserved path segment', "defineTestId('__proto__.hero')", 'DECLARATION_PATH', 'invalid path segments'],
    ['a non-identifier path segment', "defineTestId('app.1hero')", 'DECLARATION_PATH', 'invalid path segments'],
    ['options that are not a literal object', "defineTestId('app.hero', shared)", 'DECLARATION_GRAMMAR', 'options must be a literal object'],
    ['a third argument', "defineTestId('app.hero', { value: 'x' }, 1)", 'DECLARATION_GRAMMAR', 'at most two arguments'],
    ['kind together with kindMode', "defineTestId('app.hero', { kind: 'id', kindMode: 'generic' })", 'DECLARATION_TYPE', 'mutually exclusive'],
    ['an empty kind', "defineTestId('app.hero', { kind: '' })", 'DECLARATION_TYPE', 'must be a non-empty string'],
    ['a kindMode outside the grammar', "defineTestId('app.hero', { kindMode: 'weird' })", 'DECLARATION_TYPE', "must be 'generic'"],
    ['sharedKind that is not true', "defineTestId('app.hero', { sharedKind: false })", 'DECLARATION_TYPE', 'must be true when present'],
    ['a factory prefix ending in a hyphen', "defineTestId('app.hero', { type: 'factory', prefix: 'app-' })", 'DECLARATION_TYPE', 'cannot end in a hyphen'],
    ['an empty value', "defineTestId('app.hero', { value: '' })", 'DECLARATION_TYPE', 'must be a non-empty string'],
    ['a blank note', "defineTestId('app.hero', { note: '   ' })", 'DECLARATION_TYPE', 'must be a non-empty string'],
    ['an option a declaration does not have', "defineTestId('app.hero', { arbitrary: 1 })", 'UNKNOWN_OPTION', 'unknown option(s)'],
    ['an option a static declaration does not have', "defineTestId('app.hero', { aliases: [] })", 'UNKNOWN_OPTION', 'unknown option(s) for a static declaration: aliases'],
    ['aliases that are not an array', "defineTestId('app.hero', { type: 'factory', aliases: 'x' })", 'DECLARATION_TYPE', 'requires a factory and an array'],
    ['an alias that is not an object', "defineTestId('app.hero', { type: 'factory', aliases: ['x'] })", 'DECLARATION_TYPE', 'each alias must be a literal'],
    ['an alias without a reason', "defineTestId('app.hero', { type: 'factory', aliases: [{ target: 'app.other' }] })", 'DECLARATION_TYPE', 'needs a dot-path'],
    ['keySamples that is not an array', "defineTestId('app.hero', { type: 'factory', keySamples: 'x' })", 'DECLARATION_TYPE', 'must be an array'],
    ['a keySamples entry of the wrong type', "defineTestId('app.hero', { type: 'factory', keySamples: [{}] })", 'DECLARATION_TYPE', 'string, number, or a tuple'],
    ['a tuple key sample without a codec', "defineTestId('app.hero', { type: 'factory', keySamples: [['a', 2]] })", 'DECLARATION_TYPE', 'needs option "keyCodec"'],
    ['a tuple key sample of the wrong arity', "defineTestId('app.hero', { type: 'factory', keySamples: [['a']], keyCodec: ['string', 'number'] })", 'DECLARATION_TYPE', 'must have 2 part(s)'],
    ['keyCodec on a static declaration', "defineTestId('app.hero', { keyCodec: ['string'] })", 'DECLARATION_TYPE', 'keyCodec'],
    ['a scope that is not an object', 'defineTestIdScope(myScope)', 'DECLARATION_GRAMMAR', 'takes one literal object'],
    ['a scope mode outside the grammar', "defineTestIdScope({ name: 'ns', parent: 'app.hero', target: 'app.hero', mode: 'nope' })", 'DECLARATION_SCOPE', 'modes in { exact, family }'],
  ];

  for (const [name, declaration, code, message] of grammar) {
    test(`${code}: ${name}`, () => {
      const f = fixture({
        'src/a.testids.ts': `import { defineTestId } from '@playwright-elements/testids';
import { defineTestIdScope } from '@playwright-elements/testids/registry';
export const hero = ${declaration};
`,
      });
      const result = f.runJson('generate');
      expectStatus(result, 2);
      expect(codesOf(result.diagnostics)).toContain(code);
      expect(result.diagnostics[0].message).toContain(message);
      expect(result.diagnostics[0].location).toMatch(/a\.testids\.ts:\d+:\d+/);
      expect(f.exists('src/testIds/registry.generated.ts')).toBe(false);
    });
  }

  test('a negative key sample is a literal, and a composite one is emitted', () => {
    const f = fixture({
      'src/a.testids.ts': `import { defineTestId } from '@playwright-elements/testids';
export const hero = defineTestId('app.hero', { type: 'factory', keySamples: [-1, ['a', 2]], keyCodec: ['string', 'number'] });
`,
    });
    const result = f.runJson('generate');
    expectStatus(result, 0);
    expect(result.diagnostics).toEqual([]);
    // Samples are validated, not emitted: the factory is what reaches the artifact.
    expect(f.read('src/testIds/registry.generated.ts')).toContain('factory<"app.hero">');
  });

  test('DECLARATION_TYPE: an unknown option value is reported at the declaration', () => {
    const f = fixture({
      'src/a.testids.ts': `import { defineTestId } from '@playwright-elements/testids'
export const hero = defineTestId('app.hero', { type: 'nope' })
`,
    });
    const result = f.runJson('generate');
    expectStatus(result, 2);
    expect(codesOf(result.diagnostics)).toContain('DECLARATION_TYPE');
    expect(result.diagnostics[0].location).toMatch(/a\.testids\.ts:\d+:\d+/);
    expect(result.diagnostics[0].message).toContain('factory');
  });

  test('DECLARATION_SCOPE: a malformed scope marker is rejected with the field grammar', () => {
    const f = fixture({
      'src/a.testids.ts': `import { defineTestId } from '@playwright-elements/testids'
import { defineTestIdScope } from '@playwright-elements/testids/registry'
export const hero = defineTestId('app.hero')
export const heroLocation = defineTestIdScope({ name: 'not a name', parent: 'app.hero', target: 'app.hero' })
`,
    });
    const result = f.runJson('generate');
    expectStatus(result, 2);
    expect(codesOf(result.diagnostics)).toContain('DECLARATION_SCOPE');
    expect(result.diagnostics[0].message).toContain('exact');
  });

  test('DUPLICATE_OPTION: the same option twice fails instead of silently winning', () => {
    const f = fixture({
      'src/a.testids.ts': `import { defineTestId } from '@playwright-elements/testids'
export const hero = defineTestId('app.hero', { type: 'factory', type: 'bare' })
`,
    });
    const result = f.runJson('generate');
    expectStatus(result, 2);
    expect(codesOf(result.diagnostics)).toContain('DUPLICATE_OPTION');
    expect(result.diagnostics[0].related, 'the first occurrence is the related location').toBeDefined();
  });

  test('DUPLICATE_VALUE: two statics with one value report both declarations', () => {
    const f = fixture({
      'src/a.testids.ts': `import { defineTestId } from '@playwright-elements/testids'
export const one = defineTestId('app.one', { value: 'shared-marker' })
export const two = defineTestId('app.two', { value: 'shared-marker' })
`,
    });
    const result = f.runJson('generate');
    expectStatus(result, 2);
    expect(codesOf(result.diagnostics)).toContain('DUPLICATE_VALUE');
    expect(result.diagnostics[0].message).toContain('shared-marker');
    expect(result.diagnostics[0].related).toBeDefined();
  });

  test('INVALID_ALIAS: an alias without a real selector overlap is not a permission', () => {
    const f = fixture({
      'src/a.testids.ts': `import { defineTestId } from '@playwright-elements/testids'
export const row = defineTestId('shop.row', { type: 'factory', aliases: [{ target: 'shop.other', reason: 'legacy' }] })
export const other = defineTestId('shop.other', { value: 'unrelated-value' })
`,
    });
    const result = f.runJson('generate');
    expectStatus(result, 2);
    expect(codesOf(result.diagnostics)).toContain('INVALID_ALIAS');
    expect(result.diagnostics[0].message).toContain('shop.other');
  });

  test('MIGRATE_ALIAS: an aliasPrefixes entry with no target keeps the migration incomplete', () => {
    const f = fixture({
      'src/a.testids.ts': BASIC_TESTIDS,
      'legacy.ts': `import { factory } from '@playwright-elements/testids'
export const ids = {
  row: factory('market-row', { aliasPrefixes: ['never-declared'] }),
  rowX: factory('market-row-x'),
} as const
`,
    });
    const result = f.runJson('migrate', '--from', 'legacy.ts');
    expectStatus(result, 2);
    expect(codesOf(result.diagnostics)).toContain('MIGRATE_ALIAS');
    expect(result.diagnostics[0].message).toContain('never-declared');
  });
});
