/**
 * The Vite adapter's artifact hooks: the HTML entry, `public/`, the emitted
 * bundle and the files on disk.
 *
 * These hooks only run inside a real `vite build` in this suite, and a fixture
 * build inlines the plugin into Vite's temporary config bundle
 * (`vite.config.ts.timestamp-*.mjs`). The lines execute there but the dump
 * cannot attribute them to `src/vite`, so the last line of defence - the checks
 * whose whole job is to refuse an artifact that still carries a test ID - was
 * measured as untested and asserted nowhere in process. A refusal that does not
 * fire is a production build that ships `data-testid`.
 *
 * Every case here calls one hook the way Rollup and Vite call it, on a project
 * built in a temp directory, and asserts the diagnostic or the absence of one.
 */

import { test, expect } from '@playwright/test';
import { Buffer } from 'node:buffer';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { testIdsPlugin, type TestIdsVitePlugin } from '../src/vite/index';

const dirs: string[] = [];

test.afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  delete process.env.PE_TESTIDS;
});

const TSCONFIG = JSON.stringify({
  compilerOptions: { jsx: 'preserve', strict: true, types: [] },
  include: ['src'],
});

/** A project that analyses cleanly, so a refusal can only come from the hook under test. */
const BASE: Record<string, string> = {
  'tsconfig.json': TSCONFIG,
  'src/view.tsx': 'export const view = () => <main />;\n',
};

const write = (dir: string, files: Record<string, string>): void => {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
};

/** A temp project on disk. Realpathed, because every path the adapter answers is. */
const projectOf = (files: Record<string, string>): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pe-artifacts-')));
  dirs.push(dir);
  write(dir, files);
  return dir;
};

interface Recorder {
  readonly errors: string[];
  error(message: string | { message: string }): never;
}

/**
 * The Rollup hook context. `error` must THROW: Rollup fails the build from it,
 * and a fake that returned would let the rest of the hook run on a bundle it
 * already refused.
 */
const contextOf = (): Recorder => {
  const errors: string[] = [];
  return {
    errors,
    error(message: string | { message: string }): never {
      const text = typeof message === 'string' ? message : message.message;
      errors.push(text);
      throw new Error(text);
    },
  };
};

interface StartOptions {
  readonly command?: 'build' | 'serve';
  /** A directory name inside the project, or an absolute path, or false. */
  readonly publicDir?: string | false;
  readonly copyPublicDir?: boolean;
}

/** The plugin, resolved and started, as Vite starts it before the first module. */
const started = async (
  files: Record<string, string>,
  { command = 'build', publicDir, copyPublicDir }: StartOptions = {},
): Promise<{ readonly dir: string; readonly plugin: TestIdsVitePlugin; readonly ctx: Recorder }> => {
  const dir = projectOf(files);
  const plugin = testIdsPlugin();
  const ctx = contextOf();
  // Vite hands the plugin an absolute `publicDir`; a relative name here is
  // anchored to the project so the case reads as the config a user writes.
  const configured = typeof publicDir === 'string' ? resolve(dir, publicDir) : publicDir;
  plugin.apply({ root: dir, command }, { command });
  plugin.configResolved({ root: dir, command, publicDir: configured, build: { copyPublicDir } });
  await plugin.buildStart.call(ctx);
  return { dir, plugin, ctx };
};

/** Runs `body` with `PE_TESTIDS` set to `value`, restoring the real environment. */
const inLane = (value: string | undefined, body: () => void): void => {
  const before = process.env.PE_TESTIDS;
  if (value === undefined) delete process.env.PE_TESTIDS;
  else process.env.PE_TESTIDS = value;
  try {
    body();
  } finally {
    if (before === undefined) delete process.env.PE_TESTIDS;
    else process.env.PE_TESTIDS = before;
  }
};

// ---------------------------------------------------------------------------
// apply + transformIndexHtml: the HTML entry is not a module
// ---------------------------------------------------------------------------

test.describe('the HTML entry is refused in the stripping lane, with coordinates', () => {
  test('an attribute written in the entry names the file, the line and the column', () => {
    const plugin = testIdsPlugin();
    plugin.apply({ root: process.cwd(), command: 'build' }, { command: 'build' });
    expect(() => plugin.transformIndexHtml('<!doctype html>\n<div data-testid="legacy">x</div>')).toThrow(
      /index\.html:2:6 RAW_ATTRIBUTE/,
    );
  });

  test('an entry with no attribute is passed through untouched', () => {
    const plugin = testIdsPlugin();
    plugin.apply({ root: process.cwd(), command: 'build' }, { command: 'build' });
    const html = '<!doctype html>\n<div class="legacy">x</div>';
    expect(plugin.transformIndexHtml(html)).toBe(html);
  });

  test('a dev command is not the lane that refuses, and PE_TESTIDS=on overrides a build', () => {
    const html = '<div data-testid="legacy">x</div>';
    const serving = testIdsPlugin();
    serving.apply({ root: process.cwd(), command: 'serve' }, { command: 'serve' });
    expect(serving.transformIndexHtml(html)).toBe(html);

    inLane('on', () => {
      const building = testIdsPlugin();
      building.apply({ root: process.cwd(), command: 'build' }, { command: 'build' });
      expect(building.transformIndexHtml(html)).toBe(html);
    });
  });

  test('apply answers true: the plugin serves both commands', () => {
    const plugin = testIdsPlugin();
    expect(plugin.apply({ root: process.cwd(), command: 'build' }, { command: 'build' })).toBe(true);
    expect(plugin.apply({ root: process.cwd(), command: 'serve' }, { command: 'serve' })).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// scanPublicDir: Vite copies public/ verbatim and after the bundle scan
// ---------------------------------------------------------------------------

test.describe('a file in public/ that spells the attribute fails the build', () => {
  test('an HTML page names the file, the line and the column', async () => {
    await expect(
      started({ ...BASE, 'public/index.html': '<!doctype html>\n<div data-testid="legacy">x</div>\n' }),
    ).rejects.toThrow(/public\/index\.html:2:6 RETAINED_ATTRIBUTE/);
  });

  test('an SVG is copied verbatim too, so it is held to the same rule', async () => {
    await expect(started({ ...BASE, 'public/icon.svg': '<svg><rect data-testid="legacy"/></svg>' })).rejects.toThrow(
      /public\/icon\.svg:1:\d+ RETAINED_ATTRIBUTE/,
    );
  });

  test('a source file in public/ is refused for its stamps, not for an attribute', async () => {
    // Nothing transforms a file in public/, so a stamp call in one ships its own
    // source and path into the output directory.
    await expect(
      started({
        ...BASE,
        'public/widget.tsx': "export const widget = () => <p {...testIdProps('board.header')} />;\n",
      }),
    ).rejects.toThrow(/public\/widget\.tsx UNANALYZED_MODULE/);
  });

  test('a nested directory is walked, and an attribute in a nested page is found', async () => {
    await expect(started({ ...BASE, 'public/nested/deep/page.html': '<p DATA-TESTID="x">y</p>' })).rejects.toThrow(
      /public\/nested\/deep\/page\.html:1:\d+ RETAINED_ATTRIBUTE/,
    );
  });

  test('a clean public directory passes', async () => {
    const app = await started({ ...BASE, 'public/robots.txt': 'User-agent: *\n', 'public/index.html': '<p>x</p>\n' });
    expect(app.ctx.errors).toEqual([]);
  });
});

test.describe('the public scan is skipped when Vite would copy nothing', () => {
  test('copyPublicDir: false means there is nothing to scan', async () => {
    const app = await started(
      { ...BASE, 'public/index.html': '<div data-testid="legacy">x</div>' },
      { copyPublicDir: false },
    );
    expect(app.ctx.errors).toEqual([]);
  });

  test('publicDir: false disables the directory as well', async () => {
    const app = await started({ ...BASE, 'public/index.html': '<div data-testid="legacy">x</div>' }, { publicDir: false });
    expect(app.ctx.errors).toEqual([]);
  });

  test('a configured publicDir is the directory that is read', async () => {
    // The attribute lives in `static/`, so a scan of `public/` finds nothing.
    await expect(
      started(
        { ...BASE, 'static/index.html': '<div data-testid="legacy">x</div>' },
        { publicDir: join('static') },
      ),
    ).rejects.toThrow(/RETAINED_ATTRIBUTE/);
  });

  test('no public directory at all is not a failure', async () => {
    const app = await started(BASE);
    expect(app.ctx.errors).toEqual([]);
  });

  test('the E2E lane does not scan public/, because the attribute is meant to ship', async () => {
    process.env.PE_TESTIDS = 'on';
    const app = await started({ ...BASE, 'public/index.html': '<div data-testid="legacy">x</div>' });
    expect(app.ctx.errors).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// generateBundle / closeBundle: the emitted bundle
// ---------------------------------------------------------------------------

interface Chunk {
  fileName?: string;
  code?: string;
  source?: string | Uint8Array;
  map?: unknown;
}

/** The map a strict build must publish: no source text, no names, still decodable. */
const DIRTY = { version: 3, sourcesContent: ['const secret = 1;'], names: ['secret'], mappings: 'AAAAC' };
const SANITIZED = { version: 3, sourcesContent: [null], names: [], mappings: 'AAAA' };
const INLINE_PAYLOAD = Buffer.from(JSON.stringify(DIRTY), 'utf8').toString('base64');

/** Emits `bundle` through the adapter's `generateBundle` hook, as Rollup would. */
const emit = async (files: Record<string, string>, bundle: Record<string, unknown>): Promise<Recorder> => {
  const app = await started(files);
  app.plugin.generateBundle.handler.call(app.ctx, {}, bundle);
  return app.ctx;
};

test.describe('the bundle hooks refuse an artifact that still carries an ID', () => {
  test('an emitted HTML asset that spells the attribute is refused, by name', async () => {
    // The HTML entry is an asset, not a chunk: `transformIndexHtml` already saw
    // the source, but a page another plugin generated is only visible here.
    await expect(
      emit(BASE, { 'index.html': { fileName: 'index.html', source: '<div data-testid="x">y</div>' } }),
    ).rejects.toThrow(/RETAINED_ATTRIBUTE: "data-testid" reaches index\.html/);
  });

  test('a quoted attribute name in a chunk is refused', () => {
    // The name reaches production through a spread the analysis cannot read;
    // the emitted chunk is the last place it can be stopped.
    const refuse = async (): Promise<void> => {
      await expect(
        emit(BASE, { 'assets/app.js': { fileName: 'assets/app.js', code: 'export const a = "data-testid";' } }),
      ).rejects.toThrow(/RETAINED_ATTRIBUTE: "data-testid" reaches assets\/app\.js/);
    };
    return refuse();
  });

  test('the same name as a destructuring key is not an attribute', async () => {
    // `{ 'data-testid': _t, ...rest }` is the rest-exclusion pattern the docs
    // recommend: it is a binding key and emits nothing.
    const ctx = await emit(BASE, {
      'assets/app.js': {
        fileName: 'assets/app.js',
        code: 'export const pick = (props) => { const { "data-testid": t, ...rest } = props; return rest; };',
      },
    });
    expect(ctx.errors).toEqual([]);
  });

  test('an HTML string written by a module is refused, because it renders', async () => {
    await expect(
      emit(BASE, {
        'assets/app.js': { fileName: 'assets/app.js', code: 'export const f = (el) => { el.innerHTML = "<p data-testid=x>"; };' },
      }),
    ).rejects.toThrow(/an HTML string written by a module carries the attribute name/);
  });

  test('an unstripped testIdProps call is refused on its own', async () => {
    await expect(
      emit(BASE, { 'assets/app.js': { fileName: 'assets/app.js', code: 'const a = testIdProps("board.header");' } }),
    ).rejects.toThrow(/UNSTRIPPED_MACRO/);
  });

  test('a clean bundle is emitted without a word', async () => {
    const ctx = await emit(BASE, { 'assets/app.js': { fileName: 'assets/app.js', code: 'export const a = 1;' } });
    expect(ctx.errors).toEqual([]);
  });

  test('the E2E lane keeps the attribute, so the same bundle passes', async () => {
    process.env.PE_TESTIDS = 'on';
    const ctx = await emit(BASE, { 'assets/app.js': { fileName: 'assets/app.js', code: 'export const a = "data-testid";' } });
    expect(ctx.errors).toEqual([]);
  });

  test('a .map asset is cleaned in place, and its inline copy is re-encoded', async () => {
    const bundle: Record<string, unknown> = {
      'assets/app.js.map': { fileName: 'assets/app.js.map', source: JSON.stringify(DIRTY) },
      'assets/app.js': {
        fileName: 'assets/app.js',
        code: `const a=1;//# sourceMappingURL=data:application/json;base64,${INLINE_PAYLOAD}`,
      },
    };
    const ctx = await emit(BASE, bundle);
    expect(ctx.errors).toEqual([]);
    expect(JSON.parse((bundle['assets/app.js.map'] as Chunk).source as string)).toEqual(SANITIZED);
    expect((bundle['assets/app.js'] as Chunk).code).not.toContain(INLINE_PAYLOAD);
  });

  test('closeBundle re-scans every bundle captured earlier, so a later rewrite is caught', async () => {
    // `generateBundle` with `order: 'post'` runs after ours; a plugin that then
    // writes the attribute into the bundle is caught at the end of the build.
    const app = await started(BASE);
    const bundle: Record<string, unknown> = { 'assets/app.js': { fileName: 'assets/app.js', code: 'export const a = 1;' } };
    app.plugin.generateBundle.handler.call(app.ctx, {}, bundle);
    expect(app.ctx.errors).toEqual([]);
    (bundle['assets/app.js'] as Chunk).code = 'el.innerHTML = "<p data-testid=x>";';
    expect(() => app.plugin.closeBundle.call(app.ctx)).toThrow(/RETAINED_ATTRIBUTE/);
  });
});

// ---------------------------------------------------------------------------
// writeBundle: the files as they sit on disk
// ---------------------------------------------------------------------------

test.describe('writeBundle checks the files Vite wrote, and cleans the maps', () => {
  test('a call that survived into a written chunk is refused', async () => {
    const app = await started(BASE);
    const dir = join(app.dir, 'dist');
    mkdirSync(join(dir, 'assets'), { recursive: true });
    writeFileSync(join(dir, 'assets/app.js'), 'export const x = testIdProps("board.header");');
    expect(() => app.plugin.writeBundle.call(app.ctx, { dir }, { 'assets/app.js': { fileName: 'assets/app.js' } })).toThrow(
      /UNSTRIPPED_MACRO/,
    );
  });

  test('an inline map in a written chunk is decoded, cleaned and rewritten on disk', async () => {
    const app = await started(BASE);
    const dir = join(app.dir, 'dist');
    mkdirSync(join(dir, 'assets'), { recursive: true });
    const file = join(dir, 'assets/app.js');
    writeFileSync(file, `const a=1;//# sourceMappingURL=data:application/json;base64,${INLINE_PAYLOAD}`);
    app.plugin.writeBundle.call(app.ctx, { dir }, { 'assets/app.js': { fileName: 'assets/app.js' } });
    const written = readFileSync(file, 'utf8');
    expect(written).not.toContain(INLINE_PAYLOAD);
    expect(written).toContain('sourceMappingURL=data:application/json;base64,');
  });

  test('a separate .map file on disk is cleaned when the chunk carries a map', async () => {
    const app = await started(BASE);
    const dir = join(app.dir, 'dist');
    mkdirSync(join(dir, 'assets'), { recursive: true });
    writeFileSync(join(dir, 'assets/app.js'), 'const a=1;');
    writeFileSync(join(dir, 'assets/app.js.map'), JSON.stringify(DIRTY));
    app.plugin.writeBundle.call(app.ctx, { dir }, {
      'assets/app.js': { fileName: 'assets/app.js', map: { version: 3 } },
    });
    expect(JSON.parse(readFileSync(join(dir, 'assets/app.js.map'), 'utf8'))).toEqual(SANITIZED);
  });

  test('a chunk the build never wrote, and a .map entry, are stepped over', async () => {
    // Nothing exists at `dir`, so every entry is skipped: a build with
    // `write: false` reaches this hook with a bundle and no files.
    const app = await started(BASE);
    const dir = join(app.dir, 'dist-never-written');
    expect(() => app.plugin.writeBundle.call(app.ctx, { dir }, { 'assets/app.js': { fileName: 'assets/app.js' }, 'assets/app.js.map': { fileName: 'assets/app.js.map' } })).not.toThrow();
  });

  test('the output directory defaults to <root>/dist', async () => {
    const app = await started(BASE);
    const dir = join(app.dir, 'dist');
    mkdirSync(join(dir, 'assets'), { recursive: true });
    writeFileSync(join(dir, 'assets/app.js'), 'export const x = testIdProps("board.header");');
    // No `dir` option: the hook has to find the default on its own.
    expect(() => app.plugin.writeBundle.call(app.ctx, {}, { 'assets/app.js': { fileName: 'assets/app.js' } })).toThrow(
      /UNSTRIPPED_MACRO/,
    );
  });
});
