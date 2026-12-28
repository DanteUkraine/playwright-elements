/**
 * The Vite adapter's hooks on a project on disk, called as Vite and Vitest call them.
 *
 * An analysis of a large project takes seconds, and Vitest hands the plugin a
 * module the project never lists for every test file it runs. So the adapter may
 * read the project again only when that changes the answer: these tests count the
 * analyses and the file listings that decide on one, and hold every module to
 * the verdict it is owed.
 */

import { test, expect } from '@playwright/test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { resolveForwardEntries } from '../src/cli/forward';
import type { resolveProject } from '../src/cli/scan';
import { pathKey } from '../src/vite/paths';

const forwardModule = require(resolve(__dirname, '../lib/cli/forward.js')) as { resolveForwardEntries: typeof resolveForwardEntries };
const scanModule = require(resolve(__dirname, '../lib/cli/scan.js')) as { resolveProject: typeof resolveProject };
const { testIdsPlugin } = require(resolve(__dirname, '../lib/vite/index.js')) as typeof import('../lib/vite/index');

const original = { ...forwardModule, ...scanModule };
/** One per program built: an analysis builds one for each tsconfig that lists a file. */
let programs = 0;
/** One per reading of the tsconfigs' file lists, the one each analysis starts with included. */
let listings = 0;
const dirs: string[] = [];

test.beforeEach(() => {
  programs = 0;
  listings = 0;
  forwardModule.resolveForwardEntries = (...args) => {
    programs += 1;
    return original.resolveForwardEntries(...args);
  };
  scanModule.resolveProject = (...args) => {
    listings += 1;
    return original.resolveProject(...args);
  };
});

test.afterEach(() => {
  forwardModule.resolveForwardEntries = original.resolveForwardEntries;
  scanModule.resolveProject = original.resolveProject;
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const TSCONFIG = JSON.stringify({ compilerOptions: { jsx: 'preserve', strict: true, types: [] }, include: ['src'] });
const plain = (name: string): string => `export const ${name} = () => <p />;\n`;
const stamped = (name: string, path: string): string => `export const ${name} = () => <p {...testIdProps('${path}')} />;\n`;
/** Only the checker of the program that owns the module can prove this key a string. */
const keyed = (name: string, path: string, type = 'string'): string =>
  `export const ${name} = ({ id }: { id: ${type} }) => <p {...testIdProps('${path}', id)} />;\n`;

const write = (dir: string, files: Record<string, string>): void => {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
};

interface StartOptions {
  readonly command?: 'build' | 'serve';
  readonly forward?: readonly string[];
  /** Directories linked into the project, as [link, target]. */
  readonly links?: readonly (readonly [string, string])[];
}

/**
 * A project on disk with the plugin started on it. `load` serves a module as Vite
 * does, by its real path; `before` stands for a plugin that ran ahead of this one.
 */
const start = async (files: Record<string, string>, { command = 'serve', forward, links = [] }: StartOptions = {}) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pe-hooks-')));
  dirs.push(dir);
  write(dir, files);
  for (const [link, target] of links) symlinkSync(join(dir, target), join(dir, link), 'junction');
  const plugin = testIdsPlugin({ forward });
  const context = {
    error: (message: unknown): never => {
      throw new Error(String(message));
    },
  } as unknown as ThisParameterType<typeof plugin.buildStart>;
  plugin.apply({ root: dir, command }, { command });
  plugin.configResolved({ root: dir, command });
  await plugin.buildStart.call(context);
  return {
    dir,
    load: async (name: string, before = (text: string): string => text): Promise<string | undefined> => {
      const file = join(dir, name);
      return (await plugin.transform.call(context, before(readFileSync(file, 'utf8')), pathKey(file)))?.code;
    },
    end: (): Promise<void> => plugin.buildEnd.call(context),
  };
};

test('a test file costs no analysis, whatever its extension and however often it is served', async () => {
  const tests = ['Row.test.tsx', 'Row.spec.tsx', 'Row.test.jsx', 'nested/Row.test.tsx'].map((name) => `src/${name}`);
  const app = await start({
    'tsconfig.json': TSCONFIG,
    'src/Row.tsx': keyed('Row', 'board.row'),
    ...Object.fromEntries(tests.map((name) => [name, plain('Case')])),
  });
  expect(programs, 'the analysis buildStart runs').toBe(1);
  for (const name of tests) expect(await app.load(name), name).toBeUndefined();
  write(app.dir, { [tests[0]]: `${plain('Case')}${plain('Another')}` });
  expect(await app.load(tests[0]), 'the same file, saved in watch mode').toBeUndefined();
  expect({ programs, listings }, 'a name the scan never lists needs no listing either').toEqual({ programs: 1, listings: 1 });
  expect(await app.load('src/Row.tsx'), 'the project is still the one buildStart read').toContain('stampProps');
  expect(programs).toBe(1);
});

test('a stamp in a test file is still refused, without an analysis', async () => {
  const app = await start({ 'tsconfig.json': TSCONFIG, 'src/Row.tsx': plain('Row'), 'src/Row.test.tsx': stamped('Case', 'board.row') });
  await expect(app.load('src/Row.test.tsx')).rejects.toThrow(/src\/Row\.test\.tsx:1:\d+ \[MACRO_OUT_OF_PROJECT\]/);
  expect(programs).toBe(1);
});

test('a module no tsconfig includes costs no analysis, and its stamp is still refused', async () => {
  const app = await start({
    'tsconfig.json': TSCONFIG,
    'src/Row.tsx': plain('Row'),
    'e2e/Harness.tsx': plain('Harness'),
    'e2e/Stamped.tsx': stamped('Stamped', 'board.row'),
  });
  for (let request = 0; request < 3; request += 1) expect(await app.load('e2e/Harness.tsx')).toBeUndefined();
  expect({ programs, listings }, 'listed once, not on every request').toEqual({ programs: 1, listings: 2 });
  await expect(app.load('e2e/Stamped.tsx')).rejects.toThrow(/e2e\/Stamped\.tsx:1:\d+ \[MACRO_OUT_OF_PROJECT\]/);
  expect(programs).toBe(1);
});

test('a module created after the start joins the project in one analysis', async () => {
  const app = await start({ 'tsconfig.json': TSCONFIG, 'src/Row.tsx': stamped('Row', 'board.row') });
  write(app.dir, { 'src/Cell.tsx': keyed('Cell', 'board.cell') });
  expect(await app.load('src/Cell.tsx'), 'its key is proven by the program that now lists it').toContain('stampProps');
  expect(programs).toBe(2);
  expect(await app.load('src/Cell.tsx')).toContain('stampProps');
  expect(programs, 'served again, unchanged').toBe(2);
  write(app.dir, { 'src/Clash.tsx': stamped('Clash', 'board.row') });
  await expect(app.load('src/Clash.tsx'), 'a path the project already declares').rejects.toThrow(/DUPLICATE_PATH/);
});

test('an edited module is judged by its new text, in one analysis per edit', async () => {
  const app = await start({ 'tsconfig.json': TSCONFIG, 'src/Row.tsx': keyed('Row', 'board.row') });
  write(app.dir, { 'src/Row.tsx': keyed('Row', 'board.row', 'number') });
  await expect(app.load('src/Row.tsx')).rejects.toThrow(/MACRO_KEY_TYPE/);
  expect(programs).toBe(2);
  write(app.dir, { 'src/Row.tsx': keyed('Row', 'board.line') });
  expect(await app.load('src/Row.tsx')).toContain('board.line');
  expect(await app.load('src/Row.tsx')).toContain('board.line');
  expect(programs).toBe(3);
});

test('a module joins when an edited tsconfig starts to include it', async () => {
  const app = await start({ 'tsconfig.json': TSCONFIG, 'src/Row.tsx': plain('Row'), 'widgets/Card.tsx': plain('Card') });
  expect(await app.load('widgets/Card.tsx')).toBeUndefined();
  write(app.dir, {
    'tsconfig.json': TSCONFIG.replace('["src"]', '["src","widgets"]'),
    'widgets/Card.tsx': keyed('Card', 'widget.card'),
  });
  expect(await app.load('widgets/Card.tsx')).toContain('stampProps');
  expect(programs).toBe(2);
});

test('a module created in a referenced project joins it', async () => {
  const app = await start({
    'tsconfig.json': JSON.stringify({ files: [], references: [{ path: './app' }, { path: './kit' }] }),
    'app/tsconfig.json': TSCONFIG,
    'app/src/Row.tsx': plain('Row'),
    'kit/tsconfig.json': TSCONFIG,
    'kit/src/Button.tsx': plain('Button'),
  });
  expect(programs, 'one per referenced project').toBe(2);
  write(app.dir, { 'kit/src/Icon.tsx': keyed('Icon', 'kit.icon'), 'kit/src/Icon.test.tsx': plain('Case') });
  expect(await app.load('kit/src/Icon.test.tsx')).toBeUndefined();
  expect(programs).toBe(2);
  expect(await app.load('kit/src/Icon.tsx')).toContain('stampProps');
  expect(programs).toBe(4);
});

test('a module created in a project without a tsconfig joins the scan of src/', async () => {
  const app = await start({ 'src/Row.tsx': plain('Row') });
  write(app.dir, { 'src/Cell.tsx': keyed('Cell', 'board.cell'), 'e2e/Harness.tsx': plain('Harness') });
  expect(await app.load('e2e/Harness.tsx')).toBeUndefined();
  expect(programs).toBe(1);
  expect(await app.load('src/Cell.tsx')).toContain('stampProps');
  expect(programs).toBe(2);
});

test('a module created behind a linked directory is found by its real path, the one Vite names it by', async () => {
  const app = await start(
    { 'tsconfig.json': TSCONFIG, 'src/Row.tsx': plain('Row'), 'kit/Button.tsx': plain('Button') },
    { links: [['src/kit', 'kit']] },
  );
  write(app.dir, { 'kit/Icon.tsx': plain('Icon') });
  expect(await app.load('kit/Icon.tsx')).toBeUndefined();
  expect(programs).toBe(2);
});

test('a module that arrives while the tsconfig is broken does not cost the project its analysis', async () => {
  const app = await start({ 'tsconfig.json': TSCONFIG, 'src/Row.tsx': keyed('Row', 'board.row') });
  write(app.dir, { 'tsconfig.json': '{ "include": ', 'src/Cell.tsx': plain('Cell') });
  expect(await app.load('src/Cell.tsx')).toBeUndefined();
  expect(await app.load('src/Row.tsx'), 'a module the project held before').toContain('stampProps');
  write(app.dir, { 'tsconfig.json': TSCONFIG, 'src/Cell.tsx': keyed('Cell', 'board.cell') });
  expect(await app.load('src/Cell.tsx'), 'once the tsconfig is whole again').toContain('stampProps');
});

const banner = (text: string): string => `/* added by another plugin */\n${text}`;

test('a module another plugin changed first costs no analysis, however often it is served', async () => {
  const app = await start({
    'tsconfig.json': TSCONFIG,
    'src/Row.tsx': plain('Row'),
    'src/props.ts': "import { omitTestIdAttribute } from '@playwright-elements/testids/strippable';\nexport { omitTestIdAttribute };\n",
  });
  for (let request = 0; request < 3; request += 1) {
    expect(await app.load('src/Row.tsx', banner)).toBeUndefined();
    expect(await app.load('src/props.ts', banner)).toBeUndefined();
  }
  expect(programs).toBe(1);
  write(app.dir, { 'src/Row.tsx': `${plain('Row')}${plain('Cell')}` });
  for (let request = 0; request < 3; request += 1) expect(await app.load('src/Row.tsx', banner)).toBeUndefined();
  expect(programs, 'an edit under it is read once').toBe(2);
});

test('a stamp in a module another plugin changed first is refused with the order that fixes it', async () => {
  const app = await start({ 'tsconfig.json': TSCONFIG, 'src/Row.tsx': stamped('Row', 'board.row'), 'e2e/Out.tsx': stamped('Out', 'board.out') });
  const order = /list testIdsPlugin\(\) before that plugin/;
  await expect(app.load('src/Row.tsx', banner)).rejects.toThrow(order);
  expect(await app.load('src/Row.tsx'), 'read as it is on disk').toContain('stampProps');
  const refusal = await app.load('e2e/Out.tsx').catch((error: Error) => error.message);
  expect(refusal).toContain('MACRO_OUT_OF_PROJECT');
  expect(refusal, 'no plugin is to blame for a module no tsconfig includes').not.toMatch(order);
});

for (const command of ['serve', 'build'] as const) {
  test(`a stamp behind a linked directory is one declaration site (${command})`, async () => {
    const app = await start(
      { 'tsconfig.json': TSCONFIG, 'src/Row.tsx': stamped('Row', 'board.row'), 'kit/Icon.tsx': keyed('Icon', 'kit.icon') },
      { command, links: [['src/kit', 'kit']] },
    );
    for (const name of ['kit/Icon.tsx', 'src/Row.tsx', 'kit/Icon.tsx']) {
      expect(await app.load(name), name).not.toContain('testIdProps(');
    }
    await app.end();
    expect(programs).toBe(1);
  });
}

test('a path declared behind a linked directory and outside it is still a duplicate', async () => {
  const app = await start(
    { 'tsconfig.json': TSCONFIG, 'src/Row.tsx': stamped('Row', 'board.row'), 'kit/Icon.tsx': stamped('Icon', 'kit.icon') },
    { links: [['src/kit', 'kit']] },
  );
  write(app.dir, { 'kit/Icon.tsx': stamped('Icon', 'board.row') });
  await expect(app.load('kit/Icon.tsx')).rejects.toThrow(/\[DUPLICATE_PATH\] the semantic path "board\.row"/);
  write(app.dir, { 'kit/Icon.tsx': stamped('Icon', 'kit.glyph') });
  expect(await app.load('kit/Icon.tsx')).toContain('kit.glyph');
  write(app.dir, { 'src/Row.tsx': stamped('Row', 'kit.icon') });
  expect(await app.load('src/Row.tsx'), 'the path the linked module gave up is free').toContain('kit.icon');
});

/** What a test's mocks do on purpose: write the attribute, and forward whatever they are given. */
const MOCKS = `import Link from 'some-router/link';
export const Mock = (props) => <a data-testid="mock" {...props} />;
export const Named = () => <a {...{ 'data-testid': 'named' }} />;
export const Routed = (props) => <Link {...props} />;
`;

test('a served test file may write the attribute and forward it: nothing it renders ships', async () => {
  const app = await start(
    { 'tsconfig.json': TSCONFIG, 'src/Row.tsx': plain('Row'), 'src/Row.test.tsx': MOCKS, 'e2e/row.spec.jsx': MOCKS },
    { forward: ['./src/Row#Row'] },
  );
  expect(await app.load('src/Row.test.tsx')).toBeUndefined();
  expect(await app.load('e2e/row.spec.jsx')).toBeUndefined();
});

test('a served test file is still held to the rules on the macro', async () => {
  const app = await start({
    'tsconfig.json': TSCONFIG,
    'src/Row.tsx': plain('Row'),
    'src/Row.test.tsx': `${MOCKS}${stamped('Case', 'board.case')}`,
    'src/Cell.test.tsx': "export const testIdProps = () => ({ 'data-testid': 'x' });\n",
  });
  const refusal = await app.load('src/Row.test.tsx').catch((error: Error) => error.message);
  expect(refusal).toContain('MACRO_OUT_OF_PROJECT');
  expect(refusal, 'its mocks are not the reason').not.toMatch(/RAW_ATTRIBUTE|UNSAFE_SPREAD/);
  await expect(app.load('src/Cell.test.tsx')).rejects.toThrow(/MACRO_SHADOWED/);
});

test('a test file a build bundles is judged like any module', async () => {
  const app = await start({ 'tsconfig.json': TSCONFIG, 'src/Row.tsx': plain('Row'), 'src/Row.test.tsx': MOCKS }, { command: 'build' });
  const refusal = await app.load('src/Row.test.tsx').catch((error: Error) => error.message);
  expect(refusal).toMatch(/RAW_ATTRIBUTE[\s\S]*UNSAFE_SPREAD/);
});

test('only a test file is spared: a served module that writes or forwards the attribute is refused', async () => {
  const app = await start({ 'tsconfig.json': TSCONFIG, 'src/Row.tsx': plain('Row'), 'e2e/mocks.tsx': MOCKS });
  write(app.dir, { 'src/Mocks.tsx': MOCKS });
  for (const name of ['e2e/mocks.tsx', 'src/Mocks.tsx']) {
    const refusal = await app.load(name).catch((error: Error) => error.message);
    expect(refusal, name).toMatch(/RAW_ATTRIBUTE[\s\S]*UNSAFE_SPREAD/);
  }
});
