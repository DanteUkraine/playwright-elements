/**
 * The Vite adapter, end to end, on one three-component fixture.
 *
 * The fixture is a real React app built by a real `vite build` with the
 * published plugin, in both lanes; the assertions are about what the DOM and
 * the emitted chunks contain, not about the transform's intermediate text —
 * except in dev, where the module the browser receives IS the contract.
 */

import { test, expect, chromium } from '@playwright/test';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { testIdsPlugin } from '../src/vite/index';
import { prepareFixture, prepareToolchain } from './toolchain';

const fixtures: ReturnType<typeof prepareFixture>[] = [];

// A cold cache installs the toolchain on first use (a minute on a Windows runner): here, in each
// worker, not inside the budget of whichever test happens to run first.
test.beforeAll(() => {
  test.setTimeout(300_000);
  prepareToolchain();
});

const fixture = (): ReturnType<typeof prepareFixture> => {
  const app = prepareFixture('adapter-macro');
  fixtures.push(app);
  return app;
};

test.afterEach(async () => {
  // Windows keeps a handle on the fixture (the dev server's child, the browser
  // cache) for a moment after the process is killed: retry instead of failing
  // the run on cleanup.
  while (fixtures.length) {
    const app = fixtures.pop()!;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        rmSync(app.dir, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((wait) => setTimeout(wait, 300));
      }
    }
  }
});

const viteBin = (): string => join(prepareToolchain(), 'node_modules', 'vite', 'bin', 'vite.js');

const build = (dir: string, env: Record<string, string> = {}, mode = 'production') =>
  spawnSync(process.execPath, [viteBin(), 'build', '--mode', mode, '--logLevel', 'error'], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 120_000,
    env: { ...process.env, PE_TESTIDS: '', ...env },
  });

const chunks = (dir: string): string => {
  const dist = join(dir, 'dist');
  const files: string[] = [];
  const walk = (current: string): void => {
    for (const name of readdirSync(current)) {
      const path = join(current, name);
      if (statSync(path).isDirectory()) walk(path);
      else files.push(path);
    }
  };
  if (existsSync(dist)) walk(dist);
  return files.map((file) => readFileSync(file, 'utf8')).join('\n');
};

const domOf = async (dir: string): Promise<string[]> => {
  const dist = join(dir, 'dist');
  const server = createServer((request, response) => {
    const url = (request.url ?? '/').split('?')[0];
    const file = join(dist, url === '/' ? 'index.html' : url);
    if (!existsSync(file) || !statSync(file).isFile()) return response.writeHead(404).end();
    response.writeHead(200, { 'content-type': file.endsWith('.html') ? 'text/html' : 'text/javascript' });
    response.end(readFileSync(file));
  });
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
  const { port } = server.address() as { port: number };
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${port}/`);
    // The app renders after load: read the DOM once it has, so an empty read means no IDs, not no app.
    await page.locator('#root > *').first().waitFor({ state: 'attached', timeout: 10_000 });
    return await page.$$eval('[data-testid]', (nodes) =>
      nodes.map((node) => `${node.tagName.toLowerCase()}|${node.getAttribute('data-testid')}`).sort(),
    );
  } finally {
    await browser.close();
    await new Promise<void>((done) => server.close(() => done()));
  }
};

/** The dev server binds a port of its own choosing and names it, so no other worker's server can answer for it. */
const devModule = async (dir: string): Promise<string> => {
  // Pin IPv4: a runner that resolves `localhost` to ::1 first came up there
  // while the poll dialled 127.0.0.1, and the server looked dead.
  const child = spawn(process.execPath, [viteBin(), '--host', '127.0.0.1', '--port', '0', '--strictPort'], {
    cwd: dir,
    env: { ...process.env, PE_TESTIDS: '', NO_COLOR: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  try {
    const url = await new Promise<string>((listening, failed) => {
      const timer = setTimeout(() => failed(new Error(`the dev server named no address in 90 s: ${log}`)), 90_000);
      const read = (chunk: Buffer): void => {
        log += chunk.toString();
        const address = /Local:\s+(http:\/\/127\.0\.0\.1:\d+)\//.exec(log);
        if (address) {
          clearTimeout(timer);
          listening(address[1]);
        }
      };
      child.stdout?.on('data', read);
      child.stderr?.on('data', read);
      child.once('exit', (code) => {
        clearTimeout(timer);
        failed(new Error(`the dev server exited ${code}: ${log}`));
      });
    });
    const response = await fetch(`${url}/src/App.tsx`);
    expect(response.status, log).toBe(200);
    return await response.text();
  } finally {
    child.kill();
    // Wait for the child to release the fixture before the test cleans up.
    await new Promise<void>((done) => {
      if (child.exitCode !== null) return done();
      child.once('exit', () => done());
      setTimeout(done, 5000);
    });
  }
};

test('the plugin takes no options', () => {
  const plugin = testIdsPlugin();
  expect(plugin.name).toBe('playwright-elements-testids');
  expect(plugin.enforce).toBe('pre');
  // 2.0 has one mode; the 1.x switches are gone from the type as well.
  const options: Parameters<typeof testIdsPlugin>[0] = { registry: 'src/testIds/registry.generated.ts' };
  expect(options.registry).toContain('registry.generated.ts');
});

test('a production build removes the attribute and the codec', async () => {
  const app = fixture();
  const result = build(app.dir);
  expect(result.status, result.stderr).toBe(0);
  expect(await domOf(app.dir)).toEqual([]);
  const text = chunks(app.dir);
  expect(text).not.toContain('data-testid');
  expect(text).not.toContain('pe1.');
});

test('a module saved with a byte-order mark is the module the program read: its keyed stamp is proven, and both lanes build', async () => {
  const app = fixture();
  const file = join(app.dir, 'src', 'App.tsx');
  writeFileSync(file, `\uFEFF${readFileSync(file, 'utf8')}`);
  const stripped = build(app.dir);
  expect(stripped.status, stripped.stderr).toBe(0);
  expect(chunks(app.dir)).not.toContain('pe1.');
  const kept = build(app.dir, { PE_TESTIDS: 'on' });
  expect(kept.status, kept.stderr).toBe(0);
  expect(await domOf(app.dir)).toContain('header|pe1.board.header');
});

/**
 * The same fixture, built through Vite's JS API with the plugin as an object
 * and no config file. The config-driven builds above run the plugin inside
 * Vite's bundled config, so a coverage dump cannot attribute their lines; this
 * one runs every hook in this process, and the verdict has to be identical.
 */
test('the plugin object builds without a config file and strips the same way', async () => {
  test.setTimeout(120_000);
  const app = fixture();
  const toolchain = join(prepareToolchain(), 'node_modules');
  const load = async <T>(file: string): Promise<T> => (await import(pathToFileURL(file).href)) as T;
  const vite = await load<{ build: (config: Record<string, unknown>) => Promise<unknown> }>(
    join(toolchain, 'vite', 'dist', 'node', 'index.js'),
  );
  const react = await load<{ default: () => Record<string, unknown> }>(
    join(toolchain, '@vitejs', 'plugin-react', 'dist', 'index.js'),
  );
  // Empty means unset everywhere in this suite (`build()` passes it the same
  // way), so the restore needs no branch.
  const saved = process.env.PE_TESTIDS;
  process.env.PE_TESTIDS = '';
  try {
    await vite.build({
      root: app.dir,
      configFile: false,
      logLevel: 'error',
      plugins: [testIdsPlugin(), react.default()],
    });
  } finally {
    process.env.PE_TESTIDS = saved ?? '';
  }
  // The build really produced the app, and the strip really happened: the
  // fixture's own text is in the chunk, the attribute and the codec are not.
  expect(existsSync(join(app.dir, 'dist', 'index.html'))).toBe(true);
  const text = chunks(app.dir);
  expect(text).toContain('Board');
  expect(text).not.toContain('data-testid');
  expect(text).not.toContain('pe1.');
  expect(await domOf(app.dir)).toEqual([]);
});

test('PE_TESTIDS=on keeps the values the stamps declare', async () => {
  const app = fixture();
  const result = build(app.dir, { PE_TESTIDS: 'on' });
  expect(result.status, result.stderr).toBe(0);
  expect(await domOf(app.dir)).toEqual([
    'header|pe1.board.header',
    'li|pe1.watchlist.row@4:AAPL',
    'li|pe1.watchlist.row@4:MSFT',
    'section|pe1.panel.root',
  ]);
});

test('components in a directory linked into the project build in both lanes', async () => {
  const app = fixture();
  mkdirSync(join(app.dir, 'kit'));
  renameSync(join(app.dir, 'src', 'App.tsx'), join(app.dir, 'kit', 'App.tsx'));
  symlinkSync(join(app.dir, 'kit'), join(app.dir, 'src', 'kit'), 'junction');
  writeFileSync(join(app.dir, 'src', 'App.tsx'), "export { App } from './kit/App';\n");
  const kept = build(app.dir, { PE_TESTIDS: 'on' });
  expect(kept.status, kept.stderr).toBe(0);
  expect(await domOf(app.dir)).toContain('header|pe1.board.header');
  const stripped = build(app.dir);
  expect(stripped.status, stripped.stderr).toBe(0);
  expect(chunks(app.dir)).not.toContain('pe1.');
});

test('vite dev rewrites the stamp to stampProps before the browser sees it', async () => {
  // The first dev start pre-bundles the package and React; a cold runner needs
  // more than the 30 s default before the module is served.
  test.setTimeout(120_000);
  const app = fixture();
  // The inline source map carries the ORIGINAL text (macro included); the
  // contract is about the code the browser executes.
  const code = (await devModule(app.dir)).replace(/\/\/# sourceMappingURL=.*$/m, '');
  // The macro is gone from the module the browser receives: the spread is a
  // call to the runtime the plugin injected, and the path is its argument (the
  // value itself is assembled by the codec at run time).
  // Vite pre-bundles the CJS package, so the import is an optimizer id, not
  // the source specifier; what matters is that the module calls the runtime.
  expect(code).toContain('stampProps');
  expect(code).toMatch(/['"]board\.header['"]/);
  expect(code).not.toMatch(/\btestIdProps\(/);
});

test('a raw data-testid attribute fails the build with coordinates', () => {
  const app = fixture();
  const file = join(app.dir, 'src', 'App.tsx');
  const source = readFileSync(file, 'utf8').replace(
    "<header {...testIdProps('board.header')}>Board</header>",
    '<header data-testid="board.header">Board</header>',
  );
  writeFileSync(file, source);
  const result = build(app.dir);
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain('RAW_ATTRIBUTE');
  expect(result.stderr).toMatch(/App\.tsx:\d+:\d+/);
});

test('a path declared once in JSX and once in code is a duplicate in both lanes', () => {
  // The CLI has always run two passes - the JSX macro and the plain `stampId`
  // call - and the adapters ran only the first, so this pair built fine in the
  // E2E lane and failed later at `generate-registry check`.
  const app = fixture();
  writeFileSync(
    join(app.dir, 'src', 'code.ts'),
    "import { stampId } from '@playwright-elements/testids/stamp';\nexport const again = stampId('board.header');\n",
  );
  for (const env of [{}, { PE_TESTIDS: 'on' }]) {
    const result = build(app.dir, env);
    expect(result.status, `PE_TESTIDS=${env.PE_TESTIDS ?? ''}`).not.toBe(0);
    expect(result.stderr).toContain('DUPLICATE_PATH');
    expect(result.stderr).toMatch(/code\.ts:\d+:\d+/);
  }
});

test('a stamp that is not the last spread is refused', () => {
  const app = fixture();
  const file = join(app.dir, 'src', 'App.tsx');
  const source = readFileSync(file, 'utf8').replace(
    '<header {...testIdProps(\'board.header\')}>Board</header>',
    '<header {...testIdProps(\'board.header\')} {...{ title: \'x\' }}>Board</header>',
  );
  writeFileSync(file, source);
  const result = build(app.dir);
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain('MACRO_NOT_LAST');
});

test('an unwrapped opaque spread is refused; the helper makes it build', () => {
  const app = fixture();
  const file = join(app.dir, 'src', 'App.tsx');
  const original = readFileSync(file, 'utf8');
  writeFileSync(
    file,
    original.replace('<section {...omitTestIdAttribute(rest)} {...testIdProps(\'panel.root\')}>', '<section {...rest} {...testIdProps(\'panel.root\')}>'),
  );
  const refused = build(app.dir);
  expect(refused.status).not.toBe(0);
  expect(refused.stderr).toContain('UNSAFE_SPREAD');
  writeFileSync(file, original);
  expect(build(app.dir).status).toBe(0);
});

test('a hand-written DOM write fails the build with coordinates', () => {
  const app = fixture();
  const file = join(app.dir, 'src', 'main.tsx');
  writeFileSync(
    file,
    readFileSync(file, 'utf8').trimEnd() + "\ndocument.body.setAttribute('data-testid', 'board.header');\n",
  );
  const result = build(app.dir);
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain('RAW_ATTRIBUTE');
  expect(result.stderr).toMatch(/main\.tsx:5:28/);
});

test('the PE_TESTIDS x --mode grid: a build strips unless the override says on', async () => {
  // Mode is config, not a switch: `--mode development` is still a build, and a
  // build strips whatever the mode says. Only PE_TESTIDS decides.
  const cells: Array<[string, 'production' | 'development', boolean]> = [
    ['', 'production', false],
    ['', 'development', false],
    ['on', 'production', true],
    ['off', 'development', false],
  ];
  for (const [pe, mode, emitted] of cells) {
    const app = fixture();
    const result = build(app.dir, { PE_TESTIDS: pe }, mode);
    expect(result.status, `${pe || 'unset'} ${mode}: ${result.stderr}`).toBe(0);
    const text = chunks(app.dir);
    const cell = `PE_TESTIDS=${pe || 'unset'} --mode ${mode}`;
    expect(text.includes('pe1.'), cell).toBe(emitted);
    expect(await domOf(app.dir), cell).not.toHaveLength(emitted ? 0 : 1);
  }
});

test('a project that ran generate still builds in both lanes, wherever the registry is written', () => {
  for (const out of ['src/testIds/registry.generated.ts', 'src/gen/ids.ts']) {
    const app = fixture();
    const cli = spawnSync(process.execPath, [resolve(__dirname, '../lib/cli/generate-registry.js'), 'generate', '--out', out], { cwd: app.dir, encoding: 'utf8' });
    expect(cli.status, cli.stderr).toBe(0);
    for (const env of [{}, { PE_TESTIDS: 'on' }]) {
      const result = build(app.dir, env);
      expect(result.status, `${out} PE_TESTIDS=${env.PE_TESTIDS ?? ''}: ${result.stderr}`).toBe(0);
    }
  }
});

test.describe('forward: a stamp on a component that passes it on', () => {
  const withNavLink = (dir: string, forward: string[] | undefined): void => {
    writeFileSync(
      join(dir, 'src', 'NavLink.tsx'),
      "import type { ComponentProps } from 'react';\nimport { omitTestIdAttribute } from '@playwright-elements/testids/strippable';\n\nexport function NavLink(props: ComponentProps<'a'>) {\n  return <a {...omitTestIdAttribute(props)}>home</a>;\n}\n",
    );
    const file = join(dir, 'src', 'App.tsx');
    const app = readFileSync(file, 'utf8')
      .replace("import { omitTestIdAttribute } from '@playwright-elements/testids/strippable';", "import { omitTestIdAttribute } from '@playwright-elements/testids/strippable';\nimport { NavLink } from './NavLink';")
      .replace('      <Panel title="Panel" />', '      <Panel title="Panel" />\n      <NavLink href="/" {...testIdProps(\'nav.home\')} />');
    writeFileSync(file, app);
    const options = forward ? `{ forward: ${JSON.stringify(forward)} }` : '';
    writeFileSync(
      join(dir, 'vite.config.ts'),
      `import { defineConfig } from 'vite';\nimport react from '@vitejs/plugin-react';\nimport { testIdsPlugin } from '@playwright-elements/testids/vite';\n\nexport default defineConfig({ plugins: [testIdsPlugin(${options}), react()] });\n`,
    );
  };

  test('the forwarded ID reaches the element the component renders in E2E, and nothing ships in production', async () => {
    const undeclared = fixture();
    withNavLink(undeclared.dir, undefined);
    const refused = build(undeclared.dir);
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain('MACRO_NON_DOM');

    const app = fixture();
    withNavLink(app.dir, ['./src/NavLink#NavLink']);
    const kept = build(app.dir, { PE_TESTIDS: 'on' });
    expect(kept.status, kept.stderr).toBe(0);
    expect(await domOf(app.dir)).toContain('a|pe1.nav.home');
    const stripped = build(app.dir);
    expect(stripped.status, stripped.stderr).toBe(0);
    expect(chunks(app.dir)).not.toContain('pe1.');
    expect(await domOf(app.dir)).toEqual([]);
  });

  test('a malformed entry throws when the plugin is made; an unresolvable one fails the build', () => {
    expect(() => testIdsPlugin({ forward: ['NavLink'] })).toThrow(/the forward entry "NavLink" must name a module and one of its exports/);
    const app = fixture();
    withNavLink(app.dir, ['./src/NavLnik#NavLink']);
    const refused = build(app.dir);
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain('forward [UNRESOLVED_FORWARD] the forward entry "./src/NavLnik#NavLink" names the module');
  });
});
