/**
 * Round-4 branch coverage for the strict adapter.
 *
 * The lane fixtures exercise whole builds in child processes; these tests run
 * the plugin in-process against `lib/` and pin the narrow branches the lanes
 * cannot reach cheaply: alias resolution forms, `?raw` marker resolution
 * through re-export barrels, the `dangerouslySetInnerHTML` check, declaration
 * option normalization, the symbol/polarity rules of key guards, and the
 * in-memory artifact + source-map passes (`generateBundle` / `closeBundle`).
 */

import { test, expect } from '@playwright/test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { testIdsPlugin } from '../lib/vite/index';

const ts = require('typescript') as typeof import('typescript');

const PKG_ROOT = resolve(__dirname, '..');
const dirs: string[] = [];

test.afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const TSCONFIG = JSON.stringify({
  compilerOptions: {
    jsx: 'preserve',
    module: 'esnext',
    moduleResolution: 'bundler',
    target: 'esnext',
    paths: { '@/*': ['./src/*'] },
    baseUrl: '.',
  },
  include: ['src'],
});

const HTML = '<!doctype html><html><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>';
const MAIN = "import { App } from './App';\nexport default App;\n";

const project = (files: Record<string, string>): string => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-r4-'));
  dirs.push(dir);
  for (const [file, content] of Object.entries(files)) {
    const full = join(dir, file);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }
  const scope = join(dir, 'node_modules', '@playwright-elements');
  mkdirSync(scope, { recursive: true });
  symlinkSync(PKG_ROOT, join(scope, 'testids'), 'dir');
  return dir;
};

interface Analysis {
  readonly failure: string | undefined;
  readonly dir: string;
  readonly code: (file: string) => Promise<string | null>;
  readonly artifact: (bundle: Record<string, { code?: string; source?: string | Uint8Array }>) => string | undefined;
  readonly html: (document: string) => string;
  readonly buildEnd: (moduleIds: string[]) => Promise<string | undefined>;
  readonly plugin: ReturnType<typeof testIdsPlugin>;
}

const analyse = async (
  files: Record<string, string>,
  config: Record<string, unknown> = {},
  pluginOptions: Record<string, unknown> = { strip: 'strict' },
): Promise<Analysis> => {
  const dir = project({ 'tsconfig.json': TSCONFIG, 'index.html': HTML, 'src/main.tsx': MAIN, ...files });
  const plugin = testIdsPlugin(pluginOptions as never);
  plugin.configResolved({ root: dir, command: 'build', ...config } as never);
  let failure: string | undefined;
  try {
    await plugin.buildStart.call({
      error(message: string): never {
        throw new Error(message);
      },
    } as never);
  } catch (error) {
    failure = (error as Error).message;
  }
  return {
    failure,
    dir,
    plugin,
    /** Runs buildEnd over a module id list, like Vite would after the build. */
    buildEnd: async (moduleIds) => {
      const context = {
        getModuleIds: () => moduleIds,
        error(message: string): never {
          throw new Error(message);
        },
      };
      try {
        await plugin.buildEnd.call(context as never);
        return undefined;
      } catch (error) {
        return (error as Error).message;
      }
    },
    code: async (file) => {
      if (failure) return null;
      const result = await plugin.transform('', join(dir, file));
      return result === null ? readFileSync(join(dir, file), 'utf8') : result.code;
    },
    artifact: (bundle) => {
      const context = {
        error(message: string): never {
          throw new Error(message);
        },
      };
      try {
        plugin.generateBundle.handler.call(context as never, {}, bundle as never);
        return undefined;
      } catch (error) {
        return (error as Error).message;
      }
    },
    html: (document: string): string => plugin.transformIndexHtml(document, {}) as string,
  };
};

const rewritten = async (
  files: Record<string, string>,
  file: string,
  config: Record<string, unknown> = {},
  pluginOptions: Record<string, unknown> = { strip: 'strict' },
): Promise<string> => {
  const analysis = await analyse(files, config, pluginOptions);
  expect(analysis.failure, 'the analysis refused a project it should accept').toBeUndefined();
  return (await analysis.code(file)) ?? '';
};

const refusal = async (
  files: Record<string, string>,
  config: Record<string, unknown> = {},
  pluginOptions: Record<string, unknown> = { strip: 'strict' },
): Promise<string[]> => {
  const analysis = await analyse(files, config, pluginOptions);
  expect(analysis.failure, 'the analysis accepted a project it should refuse').toBeDefined();
  return (analysis.failure ?? '').split('\n').map((line) => line.trim());
};

const diagnostics = (lines: readonly string[]): string[] => lines.filter((line) => /^\S+:\d+:\d+ /.test(line));

const assertParses = (code: string): void => {
  const source = ts.createSourceFile('/virtual/probe.tsx', code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const parsed = (source as unknown as { parseDiagnostics?: readonly { messageText: string }[] }).parseDiagnostics ?? [];
  expect(parsed.map((entry) => entry.messageText)).toEqual([]);
};

const RETRY_DECL =
  "import { defineTestId } from '@playwright-elements/testids';\nexport const retryId = defineTestId('app.retry', { type: 'factory' });\n";
const DECL = { 'src/testIds/declarations.ts': RETRY_DECL };
const APP = (body: string) =>
  `import { testIdProps } from '@playwright-elements/testids';\nimport { retryId } from './testIds/declarations';\n\n${body}\n`;

const KEYS_REGISTRY = [
  '// Generated by generate-registry. Edit the defineTestId declarations to update this file.',
  "import { factory, sid } from '@playwright-elements/testids/builder'",
  '',
  'export const ids = { app: { retry: factory<"app.retry">("app-retry") } } as const',
  '',
  'function encodeKeyV1(parts: readonly (string | number)[], types: readonly (\'string\' | \'number\')[]): string {',
  "  if (parts.length !== types.length) throw new TypeError('Invalid test ID key arity')",
  "  return 'v1' + types.map((type, index) => { const part = parts[index]; if (typeof part !== type || (typeof part === 'number' && !Number.isFinite(part))) throw new TypeError('Invalid test ID key segment'); const value = Object.is(part, -0) ? '-0' : String(part); return type[0] + value.length + ':' + value }).join('')",
  '}',
  'export const keys = { app: { retry: (...parts: [string, number]) => encodeKeyV1(parts, [\'string\', \'number\']) } } as const',
  '',
].join('\n');

const CODEC_DECL =
  "import { defineTestId } from '@playwright-elements/testids';\nexport const retryId = defineTestId('app.retry', { type: 'factory', keyCodec: ['string', 'number'] });\n";

test.describe('alias resolution forms', () => {
  test('an object-form alias maps the import prefix', async () => {
    const code = await rewritten(
      {
        'src/testIds/index.ts': "export const marker = 'm';\n",
        'src/App.tsx':
          "import { testIdProps } from '@playwright-elements/testids';\nimport { marker } from '@bar/testIds';\n\nexport const App = () => <h1 data-x={marker} {...testIdProps('app-root')}>ok</h1>;\n",
      },
      'src/App.tsx',
      { resolve: { alias: { '@bar': './src' } } },
    );
    expect(code).toContain('data-x={marker}');
    expect(code).not.toContain('testIdProps');
    assertParses(code);
  });

  test('an array-form alias with a regex find maps through the capture group', async () => {
    const code = await rewritten(
      {
        'src/testIds/index.ts': "export const marker = 'm';\n",
        'src/App.tsx':
          "import { testIdProps } from '@playwright-elements/testids';\nimport { marker } from '@bar/testIds';\n\nexport const App = () => <h1 data-x={marker} {...testIdProps('app-root')}>ok</h1>;\n",
      },
      'src/App.tsx',
      { resolve: { alias: [{ find: /^@bar\/(.*)$/, replacement: './src/$1' }] } },
    );
    expect(code).toContain('data-x={marker}');
    expect(code).not.toContain('testIdProps');
    assertParses(code);
  });

  test('a safe ?raw import keeps the Vite raw semantics and resolves relatively', async () => {
    const code = await rewritten(
      {
        'src/side.ts': "export const seven = 7;\n",
        'src/App.tsx':
          "import raw from './side.ts?raw';\n\nexport const App = () => <p>{raw}</p>;\n",
      },
      'src/App.tsx',
    );
    expect(code).toContain("from './side.ts?raw'");
    assertParses(code);
  });
});

test.describe('?raw markers resolve through re-export barrels', () => {
  const BARREL_PROJECT = {
    'src/testIds/declarations.ts': RETRY_DECL,
    'src/barrel.ts': [
      "export { defineTestId as make } from '@playwright-elements/testids';",
      "export type { TestId } from '@playwright-elements/testids';",
      "export * from './extra';",
      '',
    ].join('\n'),
    'src/extra.ts': "export { sid as mk } from '@playwright-elements/testids';\n",
    'src/side.ts': "import { make } from './barrel';\nexport const hidden = make('raw.secret');\n",
    'src/sideNs.ts': "import * as h from './barrel';\nexport const hidden = h.make('raw.ns');\n",
    'src/App.tsx': [
      "import { testIdProps } from '@playwright-elements/testids';",
      "import { retryId } from './testIds/declarations';",
      "import raw from './side.ts?raw';",
      "import rawNs from './sideNs.ts?raw';",
      '',
      'export const App = () => (',
      "  <main>",
      "    <h1 {...testIdProps(retryId('w1'))}>ok</h1>",
      '    <pre>{raw}{rawNs}</pre>',
      '  </main>',
      ');',
      '',
    ].join('\n'),
  };

  test('a barrel re-export of defineTestId marks the raw module as test metadata', async () => {
    const analysis = await analyse(BARREL_PROJECT);
    expect(analysis.failure).toBeUndefined();
    const verdict = await analysis.buildEnd([
      join(analysis.dir, 'src/main.tsx'),
      join(analysis.dir, 'src/App.tsx'),
      join(analysis.dir, 'src/side.ts?raw'),
      join(analysis.dir, 'src/sideNs.ts?raw'),
    ]);
    expect(verdict).toBeDefined();
    expect(verdict).toContain('UNANALYZED_MODULE');
  });

  test('a safe raw module without markers passes byte-identically', async () => {
    const code = await rewritten(
      {
        'src/safe.ts': "export function factory() { return 7; }\n",
        'src/App.tsx': "import raw from './safe.ts?raw';\n\nexport const App = () => <p>{raw}</p>;\n",
      },
      'src/App.tsx',
    );
    expect(code).toContain("from './safe.ts?raw'");
    const analysis = await analyse({
      'src/safe.ts': "export function factory() { return 7; }\n",
      'src/App.tsx': "import raw from './safe.ts?raw';\n\nexport const App = () => <p>{raw}</p>;\n",
    });
    expect(analysis.failure).toBeUndefined();
    const verdict = await analysis.buildEnd([join(analysis.dir, 'src/App.tsx'), join(analysis.dir, 'src/safe.ts?raw')]);
    expect(verdict).toBeUndefined();
  });
});

test.describe('dangerouslySetInnerHTML and raw JSX attributes', () => {
  test('a static __html carrying the attribute is refused with coordinates', async () => {
    const lines = await refusal({
      ...DECL,
      'src/App.tsx': APP(
        "export const App = () => <h1 {...testIdProps(retryId('w1'))} dangerouslySetInnerHTML={{ __html: '<span data-testid=\"react-html-marker\">Ready</span>' }} />;",
      ),
    });
    const diag = diagnostics(lines);
    expect(diag.length).toBe(1);
    expect(diag[0]).toContain('RETAINED_ATTRIBUTE');
    expect(diag[0]).toContain('dangerouslySetInnerHTML');
  });

  test('safe __html passes, and the same string as a text child stays text', async () => {
    const code = await rewritten(
      {
        ...DECL,
        'src/App.tsx': APP(
          "export const App = () => (\n  <main>\n    <h1 {...testIdProps(retryId('w1'))} dangerouslySetInnerHTML={{ __html: '<b>ok</b>' }} />\n    <p>{'<span data-testid=\"x\">t</span>'}</p>\n  </main>\n);",
        ),
      },
      'src/App.tsx',
    );
    expect(code).toContain("__html: '<b>ok</b>'");
    expect(code).toContain("'<span data-testid=");
    assertParses(code);
  });

  test('a raw attribute on a JSX element is refused, also for a custom attribute name', async () => {
    const lines = await refusal({
      ...DECL,
      'src/App.tsx': APP("export const App = () => <h1 {...testIdProps(retryId('w1'))} data-testid=\"raw\">a</h1>;"),
    });
    expect(diagnostics(lines).some((line) => line.includes('RAW_ATTRIBUTE'))).toBe(true);

    const custom = await refusal(
      {
        ...DECL,
        'src/App.tsx': APP("export const App = () => <h1 {...testIdProps(retryId('w1'))} data-qa=\"raw\">a</h1>;"),
      },
      {},
      { strip: 'strict', attribute: 'data-qa' },
    );
    expect(diagnostics(custom).some((line) => line.includes('RAW_ATTRIBUTE') && line.includes('data-qa'))).toBe(true);
  });
});

test.describe('declaration option normalization', () => {
  const STAMP = "import { testIdProps } from '@playwright-elements/testids';\n\nexport const App = () => <h1 {...testIdProps(id)}>a</h1>;\n";

  test('a computed key with an invalid value is refused before the declaration is removed', async () => {
    const lines = await refusal({
      'src/decl.ts':
        "import { defineTestId } from '@playwright-elements/testids';\nexport const id = defineTestId('app.root', { ['value']: '' });\n",
      'src/App.tsx': STAMP.replace('testIdProps(id)', "testIdProps(id)").replace("from '@playwright-elements/testids';", "from '@playwright-elements/testids';\nimport { id } from './decl';"),
    });
    expect(lines.join('\n')).toContain('value');
  });

  test('a spread of an as-const options object is normalized and refused', async () => {
    const lines = await refusal({
      'src/decl.ts':
        "import { defineTestId } from '@playwright-elements/testids';\nconst options = { value: '' } as const;\nexport const id = defineTestId('app.root', { ...options });\n",
      'src/App.tsx': "import { testIdProps } from '@playwright-elements/testids';\nimport { id } from './decl';\n\nexport const App = () => <h1 {...testIdProps(id)}>a</h1>;\n",
    });
    expect(lines.join('\n')).toContain('value');
  });

  test('a shorthand option with an invalid value is refused', async () => {
    const lines = await refusal({
      'src/decl.ts':
        "import { defineTestId } from '@playwright-elements/testids';\nconst value = '';\nexport const id = defineTestId('app.root', { value });\n",
      'src/App.tsx': "import { testIdProps } from '@playwright-elements/testids';\nimport { id } from './decl';\n\nexport const App = () => <h1 {...testIdProps(id)}>a</h1>;\n",
    });
    expect(lines.join('\n')).toMatch(/value|literal data/);
  });

  test('a method option is not plain data and is refused', async () => {
    const lines = await refusal({
      'src/decl.ts':
        "import { defineTestId } from '@playwright-elements/testids';\nexport const id = defineTestId('app.root', { note() { return 1; } });\n",
      'src/App.tsx': "import { testIdProps } from '@playwright-elements/testids';\nimport { id } from './decl';\n\nexport const App = () => <h1 {...testIdProps(id)}>a</h1>;\n",
    });
    expect(diagnostics(lines).length).toBeGreaterThanOrEqual(1);
  });

  test('a valid declaration with keyCodec before type passes', async () => {
    const code = await rewritten(
      {
        'src/testIds/registry.generated.ts': KEYS_REGISTRY,
        'src/testIds/index.ts': "export * from './registry.generated';\n",
        'src/decl.ts': CODEC_DECL,
        'src/App.tsx':
          "import { testIdProps } from '@playwright-elements/testids';\nimport { retryId } from './decl';\nimport { keys } from './testIds';\n\nexport const App = () => {\n  const key = keys.app.retry('w1', 1);\n  return <h1 {...testIdProps(retryId(key))}>a</h1>;\n};\n",
      },
      'src/App.tsx',
    );
    expect(code).toContain('<h1 >a</h1>');
    assertParses(code);
  });

  test('an empty path and a keyCodec without a factory are refused with the CLI messages', async () => {
    const empty = await refusal({
      'src/decl.ts': "import { defineTestId } from '@playwright-elements/testids';\nexport const id = defineTestId('');\n",
      'src/App.tsx': "import { testIdProps } from '@playwright-elements/testids';\nimport { id } from './decl';\n\nexport const App = () => <h1 {...testIdProps(id)}>a</h1>;\n",
    });
    expect(empty.join('\n')).toContain('at least one part');

    const codec = await refusal({
      'src/decl.ts': "import { defineTestId } from '@playwright-elements/testids';\nexport const id = defineTestId('app.x', { keyCodec: ['string'] });\n",
      'src/App.tsx': "import { testIdProps } from '@playwright-elements/testids';\nimport { id } from './decl';\n\nexport const App = () => <h1 {...testIdProps(id)}>a</h1>;\n",
    });
    expect(codec.join('\n')).toContain('keyCodec');
  });

  test('a scope declaration with an empty name field is refused', async () => {
    const lines = await refusal({
      'src/decl.ts':
        "import { defineTestIdScope } from '@playwright-elements/testids/registry';\nexport const scope = defineTestIdScope({ name: '', parent: 'app', target: 'app' });\n",
      'src/App.tsx': "import { scope } from './decl';\n\nexport const App = () => <h1 data-scope={scope.name}>a</h1>;\n",
    });
    expect(lines.join('\n')).toContain('non-empty string');
  });
});

test.describe('key guard and provenance rules', () => {
  test('a reassigned stamp binding is refused', async () => {
    const lines = await refusal({
      'src/App.tsx': [
        "import { defineTestId, testIdProps } from '@playwright-elements/testids';",
        "let id = defineTestId('app.a');",
        "id = defineTestId('app.b');",
        'export const App = () => <h1 {...testIdProps(id)}>a</h1>;',
        '',
      ].join('\n'),
    });
    expect(lines.join('\n')).toMatch(/can be reassigned|TESTID_IN_BUSINESS_CODE/);
  });

  test('a key that is not a local binding or parameter is refused', async () => {
    const lines = await refusal({
      ...DECL,
      'src/App.tsx': APP(
        "declare const globalKey: string;\nexport const App = () => <h1 {...testIdProps(retryId(globalKey))}>a</h1>;",
      ),
    });
    expect(lines.join('\n')).toContain('SIDE_EFFECT');
  });

  test('a finiteness guard on a reassigned let number is refused', async () => {
    const lines = await refusal({
      'src/testIds/registry.generated.ts': KEYS_REGISTRY,
      'src/testIds/index.ts': "export * from './registry.generated';\n",
      'src/decl.ts': CODEC_DECL,
      'src/App.tsx': [
        "import { testIdProps } from '@playwright-elements/testids';",
        "import { retryId } from './decl';",
        "import { keys } from './testIds';",
        '',
        'export const App = ({ raw }: { raw: string }) => {',
        '  let value = 1;',
        '  if (!Number.isFinite(value)) throw new Error(\'nf\');',
        '  value = Number(raw);',
        '  const key = keys.app.retry(\'w1\', value);',
        '  return <h1 {...testIdProps(retryId(key))}>a</h1>;',
        '};',
        '',
      ].join('\n'),
    });
    expect(lines.join('\n')).toMatch(/SIDE_EFFECT/);
  });

  test('the negated === false form of a finiteness guard counts; the positive form does not', async () => {
    const negated = await rewritten(
      {
        'src/testIds/registry.generated.ts': KEYS_REGISTRY,
        'src/testIds/index.ts': "export * from './registry.generated';\n",
        'src/decl.ts': CODEC_DECL,
        'src/App.tsx': [
          "import { testIdProps } from '@playwright-elements/testids';",
          "import { retryId } from './decl';",
          "import { keys } from './testIds';",
          '',
          'export const App = ({ raw }: { raw: string }) => {',
          '  const value = Number(raw);',
          '  if (Number.isFinite(value) === false) throw new Error(\'nf\');',
          '  const key = keys.app.retry(\'w1\', value);',
          '  return <h1 {...testIdProps(retryId(key))}>a</h1>;',
          '};',
          '',
        ].join('\n'),
      },
      'src/App.tsx',
    );
    expect(negated).toContain('Number.isFinite(value) === false');

    const positive = await refusal({
      'src/testIds/registry.generated.ts': KEYS_REGISTRY,
      'src/testIds/index.ts': "export * from './registry.generated';\n",
      'src/decl.ts': CODEC_DECL,
      'src/App.tsx': [
        "import { testIdProps } from '@playwright-elements/testids';",
        "import { retryId } from './decl';",
        "import { keys } from './testIds';",
        '',
        'export const App = ({ raw }: { raw: string }) => {',
        '  const value = Number(raw);',
        '  if (Number.isFinite(value)) throw new Error(\'nf\');',
        '  const key = keys.app.retry(\'w1\', value);',
        '  return <h1 {...testIdProps(retryId(key))}>a</h1>;',
        '};',
        '',
      ].join('\n'),
    });
    expect(positive.join('\n')).toContain('SIDE_EFFECT');
  });

  test('an opaque call inside the stamp argument is refused', async () => {
    const lines = await refusal({
      ...DECL,
      'src/App.tsx': APP(
        "declare function getKey(): string;\nexport const App = () => <h1 {...testIdProps(retryId(getKey()))}>a</h1>;",
      ),
    });
    expect(lines.join('\n')).toContain('calls code that may have side effects');
  });

  test('an empty-argument factory call through an as-cast reports arity at the call', async () => {
    const lines = await refusal({
      'src/testIds/registry.generated.ts': KEYS_REGISTRY,
      'src/testIds/index.ts': "export * from './registry.generated';\n",
      'src/App.tsx': [
        "import { testIdProps } from '@playwright-elements/testids';",
        "import { keys } from './testIds';",
        '',
        'export const App = () => <h1 {...testIdProps((keys.app.retry as unknown as () => string)())}>a</h1>;',
        '',
      ].join('\n'),
    });
    const diag = diagnostics(lines);
    expect(diag.length).toBe(1);
    expect(diag[0]).toContain('SIDE_EFFECT');
    expect(diag[0]).toContain('arity');
    expect(diag[0]).toContain('src/App.tsx:4:');
  });

  test('a chained const alias that runs before the key binding is refused; a parameter key passes', async () => {
    const chained = await refusal({
      ...DECL,
      'src/App.tsx': APP(
        [
          'export const App = () => {',
          '  function render() { return <h1 {...testIdProps(retryId(key))}>a</h1>; }',
          '  const alias = render;',
          '  const launch = alias;',
          '  const view = launch();',
          "  const key = 'w1';",
          '  return view;',
          '};',
        ].join('\n'),
      ),
    });
    expect(chained.join('\n')).toContain('before the key binding is initialized');

    const param = await rewritten(
      {
        ...DECL,
        'src/App.tsx': APP(
          [
            "function render(key: string) {",
            "  if (!key.trim()) throw new Error('empty key');",
            '  return <h1 {...testIdProps(retryId(key))}>a</h1>;',
            '}',
            "export const App = () => { const key = 'w1'; return render(key); };",
          ].join('\n'),
        ),
      },
      'src/App.tsx',
    );
    expect(param).toContain('render(key)');
    expect(param).toContain("if (!key.trim()) throw");
    assertParses(param);
  });

  test('a parameter reassigned after its guard is not immutable', async () => {
    const lines = await refusal({
      ...DECL,
      'src/App.tsx': APP(
        [
          'export const App = ({ key, alt }: { key: string; alt: string }) => {',
          '  if (!key.trim()) throw new Error(\'empty\');',
          '  key = alt;',
          '  return <h1 {...testIdProps(retryId(key))}>a</h1>;',
          '};',
        ].join('\n'),
      ),
    });
    expect(lines.join('\n')).toContain('SIDE_EFFECT');
  });
});

test.describe('module string literals and the HTML entry scanner', () => {
  test('an HTML string literal written to innerHTML in a module is refused', async () => {
    const lines = await refusal({
      'src/App.tsx':
        "export const App = () => {\n  const markup = '<div data-testid=\"m\">x</div>';\n  document.body.innerHTML = markup;\n  return <h1>a</h1>;\n};\n",
    });
    expect(diagnostics(lines).some((line) => line.includes('RETAINED_ATTRIBUTE'))).toBe(true);
  });

  test('the same literal through textContent passes', async () => {
    const code = await rewritten(
      {
        'src/App.tsx':
          "export const App = () => {\n  const markup = '<div data-testid=\"m\">x</div>';\n  const p = document.createElement('p');\n  p.textContent = markup;\n  return <h1>{p}</h1>;\n};\n",
      },
      'src/App.tsx',
    );
    expect(code).toContain('textContent = markup');
  });

  test('an inline module in the HTML entry is scanned with entry coordinates', async () => {
    const lines = await refusal({
      'src/App.tsx': "export const App = () => <h1>ok</h1>;\n",
      'index.html':
        '<!doctype html><html><body><div id="root"></div><script type="module">const m = \'<div data-testid="inline-marker"></div>\';document.body.insertAdjacentHTML("beforeend", m);</script><script type="module" src="/src/main.tsx"></script></body></html>',
    });
    const diag = diagnostics(lines);
    expect(diag.length).toBe(1);
    expect(diag[0]).toContain('index.html:1:');
    expect(diag[0]).toContain('RETAINED_ATTRIBUTE');
  });

  test('entities decode in attribute values but a literal entity spelling in a name stays a name', async () => {
    const analysis = await analyse({ 'src/App.tsx': "export const App = () => <h1>ok</h1>;\n" });
    const doc =
      '<!doctype html><html><body><div data-test&#105;d title="a&period;b &#65;" id="root"></div></body></html>';
    expect(analysis.html(doc)).toBe(doc);
  });

  test('a valueless attribute and a commented mention are read as HTML', async () => {
    const analysis = await analyse({ 'src/App.tsx': "export const App = () => <h1>ok</h1>;\n" });
    expect(() =>
      analysis.html('<!doctype html><html><body><div data-testid></div></body></html>'),
    ).toThrow(/RETAINED_ATTRIBUTE/);
    const commented =
      '<!doctype html><html><body><!-- <div data-testid="x"></div> --><div id="root"></div></body></html>';
    expect(analysis.html(commented)).toBe(commented);
  });
});

test.describe('the in-memory artifact and source-map passes', () => {
  test('a const HTML literal reaching a sink inside a chunk is refused by generateBundle', async () => {
    const analysis = await analyse({ 'src/App.tsx': "export const App = () => <h1>ok</h1>;\n" });
    expect(analysis.failure).toBeUndefined();
    const verdict = analysis.artifact({
      'assets/a.js': {
        code: "const m = '<div data-testid=\"sink-marker\"></div>'; el.insertAdjacentHTML('beforeend', m);",
      },
    });
    expect(verdict).toContain('RETAINED_ATTRIBUTE');
    expect(verdict).toContain('assets/a.js');
  });

  test('HTML assets are parsed as HTML; other text assets are scanned for the spelled name', async () => {
    const analysis = await analyse({ 'src/App.tsx': "export const App = () => <h1>ok</h1>;\n" });
    const htmlAsset = analysis.artifact({ 'index.html': { source: '<div data-testid="x"></div>' } });
    expect(htmlAsset).toContain('RETAINED_ATTRIBUTE');
    const textAsset = analysis.artifact({ 'notes.md': { source: 'use data-testid= in tests' } });
    expect(textAsset).toContain('RETAINED_ATTRIBUTE');
    const clean = analysis.artifact({ 'notes.md': { source: 'nothing here' } });
    expect(clean).toBeUndefined();
  });

  test('closeBundle sanitizes chunk maps and serialized .map assets (string and bytes)', async () => {
    const analysis = await analyse({ 'src/App.tsx': "export const App = () => <h1>ok</h1>;\n" });
    expect(analysis.failure).toBeUndefined();
    const dirty = 'const m = "<div data-testid=\\"x\\"></div>";';
    const bundle: Record<string, { code?: string; source?: string | Uint8Array; map?: unknown; fileName: string }> = {
      'assets/a.js': { fileName: 'assets/a.js', code: 'console.log(1);', map: { sourcesContent: [dirty], names: ['m'], mappings: 'AAAAA' } },
      'assets/a.js.map': { fileName: 'assets/a.js.map', source: JSON.stringify({ sourcesContent: [dirty], names: ['m'] }) },
      'assets/b.js.map': { fileName: 'assets/b.js.map', source: new TextEncoder().encode(JSON.stringify({ sourcesContent: [dirty] })) },
    };
    const ctx = {
      error(message: string): never {
        throw new Error(message);
      },
    };
    analysis.plugin.generateBundle.handler.call(ctx as never, {}, bundle as never);
    analysis.plugin.closeBundle.call(ctx as never);
    const chunk = bundle['assets/a.js'];
    const map = chunk.map as { sourcesContent: (string | null)[]; names: string[] };
    expect(map.sourcesContent).toEqual([null]);
    expect(map.names).toEqual([]);
    const strMap = JSON.parse(bundle['assets/a.js.map'].source as string) as { sourcesContent: (string | null)[] };
    expect(strMap.sourcesContent).toEqual([null]);
    const byteMap = JSON.parse(new TextDecoder().decode(bundle['assets/b.js.map'].source as Uint8Array)) as {
      sourcesContent: (string | null)[];
    };
    expect(byteMap.sourcesContent).toEqual([null]);
  });

  test('closeBundle refuses a test attribute that reached the final bundle', async () => {
    const analysis = await analyse({ 'src/App.tsx': "export const App = () => <h1>ok</h1>;\n" });
    const bundle = { 'assets/a.js': { fileName: 'assets/a.js', code: 'console.log(1);' } };
    const ctx = {
      error(message: string): never {
        throw new Error(message);
      },
    };
    analysis.plugin.generateBundle.handler.call(ctx as never, {}, bundle as never);
    // A post generateBundle hook rewrites the chunk after our own scan.
    bundle['assets/a.js'].code = "el.setAttribute('data-testid', 'late');";
    expect(() => analysis.plugin.closeBundle.call(ctx as never)).toThrow(/RETAINED_ATTRIBUTE/);
  });
});
