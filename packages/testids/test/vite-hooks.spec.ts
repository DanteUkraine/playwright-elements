/**
 * Unit contract of the plugin's hooks.
 *
 * `UNANALYZED_MODULE` is the last line of defence: every module the bundler
 * really emitted must have been analysed, otherwise its test metadata ships
 * untouched. The check has to be narrow (the application's own modules only) and
 * its message has to be actionable - a code plus coordinates is not enough when
 * the answer is "your import shape is wrong".
 *
 * Measured against `lib/`, where the adapter ships.
 */

import { test, expect } from '@playwright/test';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { sanitizeInlineMaps, testIdsPlugin } from '../lib/vite/index';

const dirs: string[] = [];

const project = (files: Record<string, string> = {}): string => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-build-end-'));
  dirs.push(dir);
  for (const [file, content] of Object.entries(files)) {
    const full = join(dir, file);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }
  return dir;
};

test.afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Runs `buildEnd` with a stub bundler context, returning the reported message. */
const runBuildEnd = async (root: string, ids: readonly string[]): Promise<string | undefined> => {
  const plugin = testIdsPlugin({ strip: 'strict' });
  plugin.configResolved({ root });
  const reported: string[] = [];
  const context = {
    getModuleIds: () => ids,
    error(message: string) {
      reported.push(message);
      throw new Error(message);
    },
  };
  try {
    // Awaited the way the bundler awaits it: `buildEnd` may resolve the module
    // graph through `this.resolve`, which is asynchronous.
    await plugin.buildEnd.call(context);
  } catch {
    // `error` throws, exactly like the bundler does.
  }
  return reported[0];
};

test.describe('buildEnd: UNANALYZED_MODULE', () => {
  test('names the module and explains the two real causes', async () => {
    const root = project({ 'src/App.tsx': 'export const App = () => null;\n', 'src/widgets/Card.tsx': 'export {};\n' });
    const message = await runBuildEnd(root, [join(root, 'src/App.tsx'), join(root, 'src/widgets/Card.tsx')]);
    expect(message).toBeDefined();
    expect(message).toContain('UNANALYZED_MODULE');
    expect(message).toContain('src/App.tsx');
    expect(message).toContain('src/widgets/Card.tsx');
    // The causes a reader can act on.
    expect(message).toContain('?raw');
    expect(message).toContain('import.meta.glob');
    expect(message).toContain('Import the module normally');
  });

  test('reports a verbatim query id by its file AND its query, even when the plain file was analysed', async () => {
    const root = project({
      'src/widgets/Card.tsx': "import { defineTestId } from '@playwright-elements/testids';\n\nexport const card = defineTestId('app.card');\n",
    });
    // Analyse first: the plain module is then in the analysed set, and only the
    // verbatim ?raw copy may be reported - the raw copy ships unstripped.
    const plugin = testIdsPlugin({ strip: 'strict' });
    plugin.configResolved({ root });
    await plugin.buildStart();
    const reported: string[] = [];
    const context = {
      getModuleIds: () => [join(root, 'src/widgets/Card.tsx'), `${join(root, 'src/widgets/Card.tsx')}?raw`],
      error(message: string) {
        reported.push(message);
        throw new Error(message);
      },
    };
    try {
      await plugin.buildEnd.call(context);
    } catch {
      // `error` throws, exactly like the bundler does.
    }
    expect(reported[0]).toContain('src/widgets/Card.tsx (imported with ?raw)');
    expect(reported[0]).not.toContain('?raw`), src/widgets/Card.tsx.'); // the plain id is not listed
  });

  test('a verbatim query id of a marker-free module is allowed (safe ?raw keeps its Vite semantics)', async () => {
    const root = project({ 'src/widgets/safe.ts': "export default 'runtime-safe';\n" });
    const plugin = testIdsPlugin({ strip: 'strict' });
    plugin.configResolved({ root });
    await plugin.buildStart();
    const reported: string[] = [];
    const context = {
      getModuleIds: () => [join(root, 'src/widgets/safe.ts'), `${join(root, 'src/widgets/safe.ts')}?raw`],
      error(message: string) {
        reported.push(message);
        throw new Error(message);
      },
    };
    try {
      await plugin.buildEnd.call(context);
    } catch {
      // `error` throws, exactly like the bundler does.
    }
    expect(reported).toEqual([]);
  });

  test('a dependency outside the Vite root is not this plugin business', async () => {
    const root = project({ 'src/App.tsx': 'export {};\n' });
    const outside = join(root, '..', 'linked-package', 'src', 'index.ts');
    expect(await runBuildEnd(root, [outside])).toBeUndefined();
  });

  test('node_modules, declarations and non-source modules are ignored', async () => {
    const root = project({ 'src/App.tsx': 'export {};\n' });
    expect(
      await runBuildEnd(root, [
        join(root, 'node_modules/dep/index.js'),
        join(root, 'src/types.d.ts'),
        join(root, 'src/styles.css'),
        join(root, 'src/missing.ts'),
      ]),
    ).toBeUndefined();
  });

  test('an unreadable module is reported by name instead of crashing the walk', async () => {
    const root = project({ 'src/main.ts': 'export const value = 1;\n' });
    // A directory named like a source file: reading it fails on every platform,
    // so the walk has to survive and the check has to name it.
    mkdirSync(join(root, 'src', 'broken.ts'));
    const plugin = testIdsPlugin({ strip: 'strict' });
    plugin.configResolved({ root });
    await expect(plugin.buildStart()).resolves.toBeUndefined();
    const reported: string[] = [];
    const context = {
      getModuleIds: () => [join(root, 'src', 'broken.ts')],
      error(message: string) {
        reported.push(message);
        throw new Error(message);
      },
    };
    try {
      await plugin.buildEnd.call(context);
    } catch {
      // expected
    }
    expect(reported[0]).toContain('src/broken.ts');
  });

  test('a plain (non-strict) plugin never checks the graph', async () => {
    const root = project({ 'src/App.tsx': 'export {};\n' });
    const plugin = testIdsPlugin({});
    plugin.configResolved({ root });
    await expect(
      plugin.buildEnd.call({
        getModuleIds: () => [join(root, 'src/App.tsx')],
        error: () => {
          throw new Error('must not be called');
        },
      }),
    ).resolves.toBeUndefined();
  });
});

test.describe('transform', () => {
  const PKG_ROOT = resolve(__dirname, '..');

  /** A project that can resolve the package, so helpers are recognised. */
  const app = (files: Record<string, string>): string => {
    const dir = project(files);
    mkdirSync(join(dir, 'node_modules', '@playwright-elements'), { recursive: true });
    symlinkSync(PKG_ROOT, join(dir, 'node_modules', '@playwright-elements', 'testids'), 'dir');
    return dir;
  };

  test('strips a supported stamp and leaves the rest of the module intact', async () => {
    const dir = app({
      'src/App.tsx': [
        "import { testIdProps } from '@playwright-elements/testids';",
        'export default function App() {',
        "  return <h1 {...testIdProps('app-hero')}>Ready</h1>;",
        '}',
        '',
      ].join('\n'),
    });
    const plugin = testIdsPlugin({ strip: 'strict' });
    plugin.configResolved({ root: dir });
    await plugin.buildStart();
    const file = join(dir, 'src/App.tsx');
    const result = await plugin.transform(readFileSync(file, 'utf8'), file);
    expect(result?.code).not.toContain('app-hero');
    expect(result?.code).toContain('Ready');
    // The spread is gone; the element itself is untouched.
    expect(result?.code).not.toContain('{...');
  });

  test('ignores non-project modules', async () => {
    const dir = app({ 'src/App.tsx': 'export const value = 1;\n' });
    const plugin = testIdsPlugin({ strip: 'strict' });
    plugin.configResolved({ root: dir });
    await plugin.buildStart();
    expect(await plugin.transform('a{color:red}', join(dir, 'src/styles.css'))).toBeNull();
    expect(await plugin.transform('export {};', join(dir, 'node_modules/dep/index.js'))).toBeNull();
    expect(await plugin.transform('export {};', join(dir, 'src/types.d.ts'))).toBeNull();
  });
});

test.describe('source map sanitising', () => {
  const map = {
    version: 3,
    sources: ['src/App.tsx'],
    sourcesContent: ["const hero = 'app-hero';"],
    names: ['app-hero', 'testIdProps'],
    mappings: '',
  };

  test('generateBundle never ships removed text or names through a map', () => {
    const dir = project({ 'src/App.tsx': 'export {};\n' });
    const plugin = testIdsPlugin({ strip: 'strict' });
    plugin.configResolved({ root: dir });
    const bundle = {
      'assets/app.js': { map: { ...map } },
      'assets/no-map.js': {},
    };
    // The hook is `order: 'post'` so the final HTML assets are already in the
    // bundle when it runs; the object form is what Vite receives.
    expect(plugin.generateBundle.order).toBe('post');
    plugin.generateBundle.handler.call({ error: () => { throw new Error('unused'); } }, {}, bundle as never);
    const sanitized = bundle['assets/app.js'].map;
    expect(sanitized.sourcesContent).toEqual([null]);
    expect(sanitized.names).toEqual([]);
  });

  test('writeBundle sanitises the map files that were written to disk', () => {
    const dir = project({ 'src/App.tsx': 'export {};\n' });
    const out = join(dir, 'dist', 'assets');
    mkdirSync(out, { recursive: true });
    const script = join(out, 'app.js');
    writeFileSync(script, 'console.log(1);\n//# sourceMappingURL=app.js.map');
    const mapFile = join(out, 'app.js.map');
    writeFileSync(mapFile, JSON.stringify(map));
    const plugin = testIdsPlugin({ strip: 'strict' });
    plugin.configResolved({ root: dir });
    plugin.writeBundle.call(
      { error: () => { throw new Error('unused'); } },
      { dir: join(dir, 'dist') },
      { 'assets/app.js': { fileName: 'assets/app.js', map: {} } },
    );
    const written = JSON.parse(readFileSync(mapFile, 'utf8')) as { sourcesContent: unknown[]; names: string[] };
    expect(written.sourcesContent).toEqual([null]);
    expect(written.names).toEqual([]);
  });
});

test.describe('inline source maps on disk', () => {
  const encode = (map: unknown): string => Buffer.from(JSON.stringify(map), 'utf8').toString('base64');
  type Decoded = { sourcesContent: unknown[]; names: string[]; mappings?: string };
  const decode = (code: string): Decoded => {
    const payload = code.split('base64,')[1];
    return JSON.parse(Buffer.from(payload, 'base64').toString('utf8')) as Decoded;
  };
  const removable = {
    version: 3,
    sources: ['src/App.tsx'],
    sourcesContent: ["const hero = 'app-hero';"],
    names: ['app-hero', 'testIdProps'],
    mappings: '',
  };

  test('sanitizeInlineMaps cleans the payload and keeps the code around it', () => {
    const code = `const a = 1;\n//# sourceMappingURL=data:application/json;charset=utf-8;base64,${encode(removable)}`;
    const out = sanitizeInlineMaps(code);
    expect(out.startsWith('const a = 1;')).toBe(true);
    expect(out).toContain('charset=utf-8;base64,');
    expect(decode(out).sourcesContent).toEqual([null]);
    expect(decode(out).names).toEqual([]);
    expect(JSON.stringify(decode(out))).not.toContain('app-hero');
  });

  test('a map with nothing to remove is left byte-identical', () => {
    const clean = { ...removable, sourcesContent: [null], names: [] };
    const code = `//# sourceMappingURL=data:application/json;base64,${encode(clean)}`;
    expect(sanitizeInlineMaps(code)).toBe(code);
  });

  test('the name table goes with the segments that index it', () => {
    const mapped = { ...removable, mappings: 'AAAAA,CAACC;AACAA,EAAEA' };
    const out = sanitizeInlineMaps(`//# sourceMappingURL=data:application/json;base64,${encode(mapped)}`);
    const cleaned = decode(out);
    expect(cleaned.names).toEqual([]);
    // Every segment kept its source/line/column fields and lost the name index.
    expect(cleaned.mappings).toBe('AAAA,CAAC;AACA,EAAE');
  });

  test('a mappings string that cannot be parsed is emptied, not published invalid', () => {
    const broken = { ...removable, mappings: '!!!not-vlq!!!' };
    const out = sanitizeInlineMaps(`//# sourceMappingURL=data:application/json;base64,${encode(broken)}`);
    const cleaned = decode(out);
    expect(cleaned.names).toEqual([]);
    expect(cleaned.mappings).toBe('');
  });

  test('a payload that is not JSON is left alone', () => {
    const code = '//# sourceMappingURL=data:application/json;base64,bm90LWpzb24=';
    expect(sanitizeInlineMaps(code)).toBe(code);
  });

  test('writeBundle sanitises an inline map embedded in the written script', () => {
    const dir = project({ 'src/App.tsx': 'export {};\n' });
    const out = join(dir, 'dist', 'assets');
    mkdirSync(out, { recursive: true });
    const script = join(out, 'app.js');
    writeFileSync(script, `console.log(1);\n//# sourceMappingURL=data:application/json;base64,${encode(removable)}`);
    const plugin = testIdsPlugin({ strip: 'strict' });
    plugin.configResolved({ root: dir });
    plugin.writeBundle.call(
      { error: () => { throw new Error('unused'); } },
      { dir: join(dir, 'dist') },
      { 'assets/app.js': { fileName: 'assets/app.js' } },
    );
    const written = readFileSync(script, 'utf8');
    expect(written.startsWith('console.log(1);')).toBe(true);
    expect(decode(written).sourcesContent).toEqual([null]);
    expect(decode(written).names).toEqual([]);
  });
});
