/**
 * The final HTML is scanned in memory, not only on disk.
 *
 * A `transformIndexHtml` hook with `order: 'post'` (ours or another plugin's)
 * rewrites the page after every earlier hook, and with `build.write: false`
 * nothing is ever written to disk — so the only place the final HTML exists is
 * the bundle. The plugin's `generateBundle` runs with `order: 'post'`, after
 * vite:build-html emitted the asset with every hook applied, and the asset scan
 * there refuses the policed attribute. Both Vite 8 and Vite 5.4.21 are exercised,
 * because the HTML emission pipeline differs between them.
 */

import { test, expect } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { buildLane, distText, generate, scaffold } from './strict-lanes';
import { materializePackageLink, prepareToolchain, realDir, type FixtureApp } from './toolchain';

const PKG_ROOT = resolve(__dirname, '..');
const FIXTURES = join(__dirname, 'fixtures');
const VITE5_CACHE = resolve(__dirname, '../../../node_modules/.cache/pe-testids-toolchain-vite5');
const VITE5_SPEC = [
  'vite@5.4.21',
  '@vitejs/plugin-react@4.7.0',
  'react@19.3.1',
  'react-dom@19.3.1',
  'typescript@5.9.3',
];

/** Installs the Vite 5.4.21 toolchain once per (spec, node, platform), like toolchain.ts does. */
function prepareVite5Toolchain(): string {
  const key = createHash('sha256')
    .update(JSON.stringify({ spec: VITE5_SPEC, node: process.versions.node.split('.')[0], platform: process.platform }))
    .digest('hex')
    .slice(0, 12);
  const dir = join(VITE5_CACHE, key);
  const modules = join(dir, 'node_modules');
  if (existsSync(join(modules, 'vite/package.json'))) return modules;
  mkdirSync(VITE5_CACHE, { recursive: true });
  const staging = `${dir}.staging-${process.pid}`;
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });
  writeFileSync(join(staging, 'package.json'), JSON.stringify({ name: 'pe-testids-toolchain-vite5', private: true }));
  const install = spawnSync('npm', ['install', '--no-audit', '--no-fund', '--loglevel=error', ...VITE5_SPEC], {
    cwd: staging,
    encoding: 'utf8',
    timeout: 300_000,
    shell: process.platform === 'win32',
    windowsHide: true,
  });
  if (install.status !== 0) {
    rmSync(staging, { recursive: true, force: true });
    throw new Error(`vite5 toolchain install failed (exit ${install.status}):\n${(install.stderr ?? '') + (install.stdout ?? '')}`);
  }
  try {
    renameSync(staging, dir);
  } catch {
    rmSync(staging, { recursive: true, force: true });
  }
  const link = join(modules, '@playwright-elements/testids');
  if (!existsSync(link)) {
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(PKG_ROOT, link, 'dir');
  }
  return modules;
}

/** A fixture copy bound to a specific toolchain's node_modules. */
function prepareFixtureWith(modules: string, name: string): FixtureApp {
  const source = join(FIXTURES, name);
  if (!existsSync(source)) throw new Error(`unknown fixture "${name}"`);
  const dir = realDir(mkdtempSync(join(tmpdir(), `pe-${basename(name)}-`)));
  cpSync(source, dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: `pe-${name}`, private: true, type: 'module' }));
  cpSync(modules, join(dir, 'node_modules'), { recursive: true, dereference: false });
  materializePackageLink(dir);
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/**
 * Runs `vite build` with `build.write: false` in the fixture. The runner prints
 * BUILD_OK plus which emitted HTML asset (if any) carries the attribute, or
 * BUILD_FAIL with the plugin's message.
 */
const DOC = resolve(__dirname, '../../../docs/test_ids.md');

/**
 * The consumer-side attribute scan EXACTLY as published in docs/test_ids.md,
 * read out of the doc so the runner and the documentation cannot drift apart.
 */
const documentedHasTestIdAttr = (): string => {
  const text = readFileSync(DOC, 'utf8');
  const start = text.indexOf('const hasTestIdAttr');
  if (start === -1) throw new Error('docs/test_ids.md must publish the consumer-side scan (hasTestIdAttr)');
  const end = text.indexOf('\n  };', start);
  if (end <= start) throw new Error('the published scan must be a complete function');
  // The published snippet is TypeScript (tsc --strict consumer); the runners
  // below execute it as plain JS, so the one type annotation is stripped here.
  return text.slice(start, end + 5).replace('(html: string): boolean', '(html)');
};

const RUNNER = `
import { build } from 'vite';
// The attribute in NAME position inside a tag — the exact check published in
// docs/test_ids.md (valueless, valued, any case; not data-testid-other, not text).
${documentedHasTestIdAttr()}
try {
  const out = await build({ build: { write: false, outDir: 'dist-mem' }, logLevel: 'silent' });
  const outputs = Array.isArray(out) ? out : [out];
  const hits = [];
  for (const o of outputs) {
    // rolldown-vite returns output as an array; rollup as a name -> chunk map.
    const entries = Array.isArray(o.output) ? o.output.map((c) => [c.fileName ?? '?', c]) : Object.entries(o.output);
    for (const [name, chunk] of entries) {
      const text = typeof chunk.source === 'string' ? chunk.source : typeof chunk.code === 'string' ? chunk.code : '';
      if (/\\.html?$/i.test(String(name)) && hasTestIdAttr(text)) hits.push(String(name));
    }
  }
  console.log('BUILD_OK attr=' + (hits.join(',') || 'no'));
} catch (e) {
  console.log('BUILD_FAIL');
  console.log(String((e && e.message) || e));
  process.exit(1);
}
`;

const runInMemoryBuild = (dir: string, env: Record<string, string> = {}): { status: number; output: string } => {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', RUNNER], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 120_000,
    env: { ...process.env, ...env },
  });
  return { status: result.status ?? -1, output: (result.stderr ?? '') + (result.stdout ?? '') + (result.error ? `\nspawn: ${result.error.message}` : '') };
};

const toolchains: [string, () => string][] = [
  ['vite 8.4.1', () => join(prepareToolchain(), 'node_modules')],
  ['vite 5.4.21', prepareVite5Toolchain],
];

test.describe('final HTML with build.write: false', () => {
  for (const [label, toolchain] of toolchains) {
    test(`a post-order transformIndexHtml injection is refused on ${label}`, async () => {
      test.setTimeout(300_000);
      const app = prepareFixtureWith(toolchain(), 'html-post-order-inmemory');
      try {
        scaffold(app.dir);
        generate(app.dir);
        const result = runInMemoryBuild(app.dir);
        expect(result.status, `build must fail:\n${result.output}`).toBe(1);
        expect(result.output).toContain('RETAINED_ATTRIBUTE');
        expect(result.output).toContain('index.html');
        // write: false — nothing reached the disk.
        expect(existsSync(join(app.dir, 'dist-mem'))).toBe(false);
      } finally {
        app.cleanup();
      }
    });

    test(`a clean multi-page build passes on ${label} and no emitted HTML carries the attribute`, async () => {
      test.setTimeout(300_000);
      const app = prepareFixtureWith(toolchain(), 'html-multi-page');
      try {
        scaffold(app.dir);
        generate(app.dir);
        const result = runInMemoryBuild(app.dir);
        expect(result.status, `build must succeed:\n${result.output}`).toBe(0);
        expect(result.output).toContain('BUILD_OK attr=no');
      } finally {
        app.cleanup();
      }
    });
  }
});

test.describe('fixture toolchain layout', () => {
  test('the package under test is a real copy under the fixture node_modules, not a symlink', () => {
    // Vite resolves a symlink to its real path; when that path has no
    // `node_modules` segment (Windows runner: repo on D:, temp dir on C:),
    // Vite 5's CommonJS plugin skips the CJS entry and rollup fails with
    // `"defineTestId" is not exported by .../lib/index.js`. A real copy keeps
    // the resolved id under node_modules on every OS.
    for (const [label, toolchain] of toolchains) {
      const app = prepareFixtureWith(toolchain(), 'html-multi-page');
      try {
        const link = join(app.dir, 'node_modules/@playwright-elements/testids');
        expect(lstatSync(link).isSymbolicLink(), `${label}: the package link must be materialized`).toBe(false);
        expect(existsSync(join(link, 'lib/index.js')), `${label}: the copy must contain the built entry`).toBe(true);
        expect(existsSync(join(link, 'package.json')), `${label}: the copy must contain the manifest`).toBe(true);
      } finally {
        app.cleanup();
      }
    }
  });
});

/** Attribute used as an attribute, not mentioned as a word (same rule as the lane suite). */
const USES_ATTRIBUTE = /data-testid\s*[=:]|["'`]data-testid["'`]/;

/**
 * A plugin whose `generateBundle` runs after the strict plugin's own post scan
 * can still rewrite `bundle['index.html'].source`. Where the bundle object is
 * shared by all hooks (rollup, Vite 5), `closeBundle` re-scans it and refuses
 * the build — also with `build.write: false`. On rolldown-vite (Vite 8) each
 * hook gets its own bundle copy and no hook after the last one holds the final
 * bundle, so the mutation reaches the RETURNED output but is invisible to
 * earlier plugins: the documented boundary is that a programmatic consumer
 * scans the returned `output` itself (proven below). Disk builds are verified
 * on disk on both engines (writeBundle scans every emitted file).
 */
test.describe('a post generateBundle rewrite of the HTML asset', () => {
  for (const [label, toolchain] of toolchains) {
    const rolldown = label.includes('8.');

    test(`in-memory (build.write: false) on ${label}: ${rolldown ? 'boundary — marker reaches the returned output, consumer scan detects it' : 'refused by closeBundle'}`, async () => {
      test.setTimeout(300_000);
      const app = prepareFixtureWith(toolchain(), 'html-late-bundle-marker');
      try {
        scaffold(app.dir);
        generate(app.dir);
        const result = runInMemoryBuild(app.dir);
        if (rolldown) {
          // The mutation is not visible to the plugin's hooks, so the build
          // succeeds — but the returned HTML carries the marker, which is why
          // the docs tell programmatic consumers to scan the returned output.
          expect(result.status, `build output:\n${result.output}`).toBe(0);
          expect(result.output).toContain('BUILD_OK attr=index.html');
        } else {
          expect(result.status, `build must fail:\n${result.output}`).toBe(1);
          expect(result.output).toContain('BUILD_FAIL');
          expect(result.output).toContain('RETAINED_ATTRIBUTE');
          expect(result.output).toContain('index.html');
        }
        // write: false — nothing reached the disk.
        expect(existsSync(join(app.dir, 'dist-mem'))).toBe(false);
      } finally {
        app.cleanup();
      }
    });

    test(`a disk build refuses the late marker on ${label}`, async () => {
      test.setTimeout(300_000);
      const app = prepareFixtureWith(toolchain(), 'html-late-bundle-marker');
      try {
        scaffold(app.dir);
        generate(app.dir);
        const prod = buildLane(app.dir, 'prod', {});
        expect(prod.status, `prod build must fail:\n${prod.output}`).not.toBe(0);
        expect(prod.output).toContain('RETAINED_ATTRIBUTE');
        expect(prod.output).toContain('index.html');
      } finally {
        app.cleanup();
      }
    });
  }

  test('the documented consumer-side scan of the returned output detects the late marker on vite 8.4.1', async () => {
    test.setTimeout(300_000);
    const app = prepareFixtureWith(toolchains[0][1](), 'html-late-bundle-marker');
    try {
      scaffold(app.dir);
      generate(app.dir);
      // The snippet published in docs/test_ids.md: scan every emitted HTML
      // asset of the returned output for the attribute.
      const CONSUMER = `
import { build } from 'vite';
${documentedHasTestIdAttr()}
const out = await build({ build: { write: false, outDir: 'dist-mem' }, logLevel: 'silent' });
const outputs = Array.isArray(out) ? out : [out];
let hit = 'no';
for (const o of outputs) {
  const entries = Array.isArray(o.output) ? o.output.map((c) => [c.fileName ?? '?', c]) : Object.entries(o.output);
  for (const [name, chunk] of entries) {
    const text = typeof chunk.source === 'string' ? chunk.source : typeof chunk.code === 'string' ? chunk.code : '';
    if (/\\.html?$/i.test(String(name)) && hasTestIdAttr(text)) hit = String(name);
  }
}
console.log('CONSUMER_SCAN attr=' + hit);
`;
      const result = spawnSync(process.execPath, ['--input-type=module', '-e', CONSUMER], { cwd: app.dir, encoding: 'utf8', timeout: 120_000 });
      const output = (result.stderr ?? '') + (result.stdout ?? '');
      expect(result.status, `consumer run failed:\n${output}`).toBe(0);
      expect(output).toContain('CONSUMER_SCAN attr=index.html');
    } finally {
      app.cleanup();
    }
  });
});

test.describe('HTML entry scan agrees with the Vite module graph — real builds', () => {
  const entryFixtures = [
    'html-commented-script',
    'html-note-src-attribute',
    'html-query-src-outside-include',
    'html-textarea-script',
    'html-inline-module-import',
    'html-entity-src-outside-include',
    'html-inline-import-query',
    'html-inline-import-alias',
    'html-inline-module-text-mention',
  ];
  // Entry fixtures whose contract is a refusal with HTML coordinates.
  const refusedEntryFixtures = ['html-inline-module-html-string'];
  // Entry fixtures whose inline module writes an HTML string to a TEXT sink
  // (textContent): the browser renders it as text, so the build must pass. The
  // literal stays in the JS chunk as a string, so these are asserted build-only.
  const textSinkEntryFixtures = ['html-inline-module-textcontent-string'];
  for (const [label, toolchain] of toolchains) {
    for (const name of refusedEntryFixtures) {
      test(`${name} is refused with RETAINED_ATTRIBUTE at index.html coordinates on ${label}`, async () => {
        test.setTimeout(300_000);
        const app = prepareFixtureWith(toolchain(), name);
        try {
          scaffold(app.dir);
          generate(app.dir);
          const prod = buildLane(app.dir, 'prod', {});
          expect(prod.status, `prod build must fail:\n${prod.output}`).not.toBe(0);
          expect(prod.output).toContain('RETAINED_ATTRIBUTE');
          expect(prod.output).toMatch(/index\.html:\d+:\d+/);
          const e2e = buildLane(app.dir, 'e2e', { PE_TESTIDS: 'on' });
          expect(e2e.status, `e2e build failed:\n${e2e.output}`).toBe(0);
        } finally {
          app.cleanup();
        }
      });
    }
    for (const name of textSinkEntryFixtures) {
      test(`${name} builds clean on ${label} (textContent is a text sink, not an HTML sink)`, async () => {
        test.setTimeout(300_000);
        const app = prepareFixtureWith(toolchain(), name);
        try {
          scaffold(app.dir);
          generate(app.dir);
          const prod = buildLane(app.dir, 'prod', {});
          expect(prod.status, `prod build must pass (not RETAINED_ATTRIBUTE):\\n${prod.output}`).toBe(0);
          expect(prod.output).not.toContain('RETAINED_ATTRIBUTE');
          const e2e = buildLane(app.dir, 'e2e', { PE_TESTIDS: 'on' });
          expect(e2e.status, `e2e build failed:\\n${e2e.output}`).toBe(0);
        } finally {
          app.cleanup();
        }
      });
    }
    for (const name of entryFixtures) {
      test(`${name} builds clean with a clean production artifact on ${label}`, async () => {
        test.setTimeout(300_000);
        const app = prepareFixtureWith(toolchain(), name);
        try {
          scaffold(app.dir);
          generate(app.dir);
          const prod = buildLane(app.dir, 'prod', {});
          expect(prod.status, `prod build failed:\n${prod.output}`).toBe(0);
          const e2e = buildLane(app.dir, 'e2e', { PE_TESTIDS: 'on' });
          expect(e2e.status, `e2e build failed:\n${e2e.output}`).toBe(0);
          const artifact = distText(app.dir, 'prod');
          expect(USES_ATTRIBUTE.test(artifact), 'production artifact must carry no test attribute use').toBe(false);
          expect(artifact).not.toContain('unused-marker');
          expect(artifact).not.toContain('data-testid="unused');
        } finally {
          app.cleanup();
        }
      });
    }
  }
});

/**
 * Several rollup outputs with `build.write: false`: `generateBundle` runs once
 * PER OUTPUT, and the plugin's final `closeBundle` re-scan must check EVERY
 * output's bundle — keeping only the last one let a late post-generateBundle
 * marker in an EARLIER output through on rollup (Vite 5.4.21). On rolldown-vite
 * (Vite 8) the documented boundary stands: each hook gets its own bundle copy,
 * so the mutation reaches the returned output and the consumer-side scan
 * detects it.
 */
test.describe('multi-output build.write: false — every output is re-scanned', () => {
  for (const [label, toolchain] of toolchains) {
    const rolldown = label.includes('8.');
    for (const where of ['one', 'two', 'none'] as const) {
      test(`LATE_OUTPUT=${where} on ${label}: ${where === 'none' ? 'clean build passes' : rolldown ? 'boundary — marker reaches the returned output, consumer scan detects it' : 'refused by closeBundle'}`, async () => {
        test.setTimeout(300_000);
        const app = prepareFixtureWith(toolchain(), 'html-multi-output-late-marker');
        try {
          scaffold(app.dir);
          generate(app.dir);
          const result = runInMemoryBuild(app.dir, { LATE_OUTPUT: where });
          if (where === 'none') {
            expect(result.status, `build must succeed:\n${result.output}`).toBe(0);
            expect(result.output).toContain('BUILD_OK attr=no');
          } else if (rolldown) {
            // Boundary: the build succeeds, but the returned output carries the
            // marker in one of the two outputs — the documented consumer scan
            // (same regex as RUNNER above) finds it.
            expect(result.status, `build output:\n${result.output}`).toBe(0);
            expect(result.output).toContain('BUILD_OK attr=index.html');
          } else {
            expect(result.status, `build must fail:\n${result.output}`).toBe(1);
            expect(result.output).toContain('BUILD_FAIL');
            expect(result.output).toContain('RETAINED_ATTRIBUTE');
            expect(result.output).toContain('index.html');
          }
          expect(existsSync(join(app.dir, 'dist-mem'))).toBe(false);
        } finally {
          app.cleanup();
        }
      });
    }
  }
});

/**
 * The consumer-side check published in docs/test_ids.md must parse tags, not
 * search text: the attribute in NAME position counts (valueless, valued, any
 * case, also behind a quoted `>` in another attribute), while a longer name
 * (`data-testid-other`), a text mention, a comment and a mention inside
 * another attribute's value do not. The tests read the function OUT of the
 * doc, so the two can never drift apart; the last test compiles the whole
 * published snippet under `tsc --strict` against the real vite types.
 */
test.describe('the documented consumer scan (hasTestIdAttr)', () => {
  const scan = (): ((html: string) => boolean) => {
    const source = documentedHasTestIdAttr();
    const arrow = source.replace(/^const hasTestIdAttr = /, '').replace(/;$/, '');
    return (0, eval)(`(${arrow})`) as (html: string) => boolean;
  };

  test('matches valueless, valued and mixed-case attribute uses', () => {
    const has = scan();
    expect(has('<div data-testid id="root">')).toBe(true);
    expect(has('<div data-testid="x">')).toBe(true);
    expect(has('<div DATA-TESTID>')).toBe(true);
    expect(has('<span data-testid />')).toBe(true);
    expect(has('<div class="a" data-testid="x" id="r">')).toBe(true);
  });

  test('detects the attribute behind a quoted `>` in another value, but not a mention inside one', () => {
    const has = scan();
    // DOM reports 1 element here; a substring search misses the tag end.
    expect(has('<div title="a>b" data-testid id="root">')).toBe(true);
    // DOM reports 0 elements here; a substring search finds the name.
    expect(has('<div title="example data-testid = xyz" id="root">')).toBe(false);
  });

  test('ignores a longer attribute name, a text mention, a comment and an attribute value', () => {
    const has = scan();
    expect(has('<div data-testid-other="x">')).toBe(false);
    expect(has('<p>the data-testid attribute is reserved</p>')).toBe(false);
    expect(has('<div title="data-testid is reserved">')).toBe(false);
    expect(has('<div data-note="data-testid">')).toBe(false);
    expect(has('<!-- <div data-testid="commented"> -->')).toBe(false);
  });

  test('ignores markup spelled inside a raw-text element, but still matches the element itself and later markup', () => {
    const has = scan();
    // Chromium reports 0 [data-testid] here: the textarea content is text.
    expect(has('<textarea><div data-testid="example"></div></textarea>')).toBe(false);
    expect(has('<title>data-testid</title><style>a{content:"<div data-testid>"}</style>')).toBe(false);
    expect(has('<script>document.body.innerHTML = \'<div data-testid="x">\'</script>')).toBe(false);
    expect(has('<plaintext><div data-testid="x">')).toBe(false);
    // Controls: the attribute ON the raw-text element, or after its close tag, is real.
    expect(has('<textarea data-testid></textarea>')).toBe(true);
    expect(has('<textarea>x</textarea><div data-testid>')).toBe(true);
  });

  test('a longer close-tag name does not end raw text, and noscript content is scanned', () => {
    const has = scan();
    // `</textarea-preview>` is a DIFFERENT tag: the textarea stays open, so the
    // div inside is text — Chromium reports 0 attributes.
    expect(has('<textarea>x</textarea-preview><div data-testid="x"></div></textarea>')).toBe(false);
    // noscript IS scanned: with scripting disabled its content is DOM (1 attribute).
    expect(has('<body><noscript><div data-testid="x"></div></noscript></body>')).toBe(true);
    // A real close tag with attributes still ends the raw text.
    expect(has('<textarea>x</textarea foo><div data-testid="y">')).toBe(true);
  });

  test('the whole documented snippet compiles under tsc --strict against the installed vite types', async () => {
    test.setTimeout(300_000);
    const text = readFileSync(DOC, 'utf8');
    // The docs publish several ts fences; pick the block that contains the
    // snippet instead of the first fence in the file, and close it on a fence
    // with the same indentation (the snippet sits in an indented list item).
    const block = [...text.matchAll(/^([ \t]*)```ts\r?\n([\s\S]*?)^\1```[ \t]*$/gm)].find((match) =>
      match[2].includes('hasTestIdAttr'),
    );
    expect(block !== undefined, 'docs/test_ids.md must publish the snippet').toBe(true);
    const snippet = block![2]
      .replace(/\r\n/g, '\n')
      .split('\n')
      .map((line) => line.replace(/^ {2}/, ''))
      .join('\n');
    const app = prepareFixtureWith(toolchains[0][1](), 'html-late-bundle-marker');
    try {
      writeFileSync(join(app.dir, 'consumer.mts'), `import { build } from 'vite';\n\n${snippet}\n`);
      const tsc = join(app.dir, 'node_modules', 'typescript', 'bin', 'tsc');
      const result = spawnSync(
        process.execPath,
        [tsc, '--strict', '--noEmit', '--skipLibCheck', '--target', 'es2022', '--module', 'nodenext', '--moduleResolution', 'nodenext', 'consumer.mts'],
        { cwd: app.dir, encoding: 'utf8', timeout: 120_000 },
      );
      expect(result.status, `the documented snippet must compile:\n${(result.stderr ?? '') + (result.stdout ?? '')}`).toBe(0);
    } finally {
      app.cleanup();
    }
  });
});

/**
 * A late post-generateBundle injection of a VALUELESS attribute on Vite 8 with
 * build.write: false: the build succeeds (documented boundary), the disk build
 * refuses it, and the documented consumer scan detects it in the returned
 * output — which the old `data-testid\s*=` snippet would have missed.
 */
test.describe('a valueless late marker', () => {
  for (const [label, toolchain] of toolchains) {
    const rolldown = label.includes('8.');

    test(`in-memory (write: false) on ${label}: ${rolldown ? 'boundary — consumer scan with the documented regex detects it' : 'refused by closeBundle'}`, async () => {
      test.setTimeout(300_000);
      const app = prepareFixtureWith(toolchain(), 'html-late-bundle-marker');
      try {
        scaffold(app.dir);
        generate(app.dir);
        const result = runInMemoryBuild(app.dir, { LATE_FORM: 'valueless' });
        if (rolldown) {
          expect(result.status, `build output:\n${result.output}`).toBe(0);
          expect(result.output).toContain('BUILD_OK attr=index.html');
        } else {
          expect(result.status, `build must fail:\n${result.output}`).toBe(1);
          expect(result.output).toContain('RETAINED_ATTRIBUTE');
        }
        expect(existsSync(join(app.dir, 'dist-mem'))).toBe(false);
      } finally {
        app.cleanup();
      }
    });

    test(`a disk build refuses the valueless late marker on ${label}`, async () => {
      test.setTimeout(300_000);
      const app = prepareFixtureWith(toolchain(), 'html-late-bundle-marker');
      try {
        scaffold(app.dir);
        generate(app.dir);
        const prod = buildLane(app.dir, 'prod', { LATE_FORM: 'valueless' });
        expect(prod.status, `prod build must fail:\n${prod.output}`).not.toBe(0);
        expect(prod.output).toContain('RETAINED_ATTRIBUTE');
      } finally {
        app.cleanup();
      }
    });
  }
});

/**
 * A late post-generateBundle hook can put removed source text back into the
 * final maps (chunk.map.sourcesContent and the serialized .map asset) after
 * the strict plugin's own generateBundle sanitized them. closeBundle — the
 * last hook with the bundles in hand — sanitizes them again in EVERY captured
 * bundle: on rollup (Vite 5.4.21) the returned output shares those objects, so
 * a write:false consumer also gets clean maps; on rolldown-vite (Vite 8) each
 * hook gets its own bundle copy, so the returned output is outside the plugin
 * API (documented boundary) while the files written to disk are still cleaned
 * by writeBundle.
 */
test.describe('a late post-generateBundle re-adds sourcesContent to the final maps', () => {
  const MAP_RUNNER = `
import { build } from 'vite';
try {
  const out = await build({ build: { write: false, outDir: 'dist-mem' }, logLevel: 'silent' });
  const outputs = Array.isArray(out) ? out : [out];
  let maps = 0;
  let marker = 0;
  for (const o of outputs) {
    if (!('output' in o)) continue;
    for (const chunk of o.output) {
      if (chunk.map && Array.isArray(chunk.map.sourcesContent)) {
        maps++;
        if (chunk.map.sourcesContent.some((c) => typeof c === 'string' && c.includes('source-only-test-id'))) marker++;
      }
      if (/\\.map$/i.test(chunk.fileName ?? '')) {
        const text = typeof chunk.source === 'string'
          ? chunk.source
          : chunk.source instanceof Uint8Array
            ? new TextDecoder().decode(chunk.source)
            : '';
        if (text) {
          maps++;
          if (text.includes('source-only-test-id')) marker++;
        }
      }
    }
  }
  console.log('MAPS maps=' + maps + ' marker=' + marker);
} catch (e) {
  console.log('BUILD_FAIL');
  console.log(String((e && e.message) || e));
  process.exit(1);
}
`;
  const runMaps = (dir: string, env: Record<string, string> = {}): { status: number; output: string } => {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', MAP_RUNNER], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 120_000,
      env: { ...process.env, ...env },
    });
    return { status: result.status ?? -1, output: (result.stderr ?? '') + (result.stdout ?? '') };
  };

  for (const [label, toolchain] of toolchains) {
    const rolldown = label.includes('8.');

    test(`write: false on ${label}: ${rolldown ? 'boundary — separate bundle copies per hook, the returned maps may carry the marker' : 'returned maps are cleaned by closeBundle'}`, async () => {
      test.setTimeout(300_000);
      const app = prepareFixtureWith(toolchain(), 'html-late-sourcemap-marker');
      try {
        scaffold(app.dir);
        generate(app.dir);
        const result = runMaps(app.dir);
        expect(result.status, `build must succeed:\\n${result.output}`).toBe(0);
        const m = result.output.match(/MAPS maps=(\d+) marker=(\d+)/);
        expect(m !== null, `runner output:\\n${result.output}`).toBe(true);
        expect(Number(m![1]), 'at least one map must be inspected').toBeGreaterThan(0);
        if (rolldown) {
          // Documented boundary: rolldown-vite hands each hook its own bundle
          // copy, so the plugin cannot reach the returned output — the marker
          // is visible to the programmatic consumer there.
          expect(Number(m![2])).toBeGreaterThan(0);
        } else {
          // rollup shares the bundle object: closeBundle re-sanitizes it, and
          // the returned output (same objects) is clean.
          expect(Number(m![2]), `returned maps must be clean:\\n${result.output}`).toBe(0);
        }
      } finally {
        app.cleanup();
      }
    });

    test(`a disk build on ${label} leaves no marker in the written maps`, async () => {
      test.setTimeout(300_000);
      const app = prepareFixtureWith(toolchain(), 'html-late-sourcemap-marker');
      try {
        scaffold(app.dir);
        generate(app.dir);
        const prod = buildLane(app.dir, 'prod', {});
        expect(prod.status, `prod build failed:\\n${prod.output}`).toBe(0);
        const artifact = distText(app.dir, 'prod');
        expect(artifact, 'the marker must not reach the written .map files').not.toContain('source-only-test-id');
      } finally {
        app.cleanup();
      }
    });
  }

  test('multi-output write: false on vite 5.4.21 with the marker only in the FIRST output: both outputs come back clean', async () => {
    test.setTimeout(300_000);
    const app = prepareFixtureWith(toolchains[1][1](), 'html-late-sourcemap-marker');
    try {
      scaffold(app.dir);
      generate(app.dir);
      const result = runMaps(app.dir, { MULTI_OUTPUT: '1', LATE_OUTPUT: 'one' });
      expect(result.status, `build must succeed:\\n${result.output}`).toBe(0);
      const m = result.output.match(/MAPS maps=(\d+) marker=(\d+)/);
      expect(m !== null, `runner output:\\n${result.output}`).toBe(true);
      expect(Number(m![1])).toBeGreaterThan(0);
      expect(Number(m![2]), `every output's returned maps must be clean:\\n${result.output}`).toBe(0);
    } finally {
      app.cleanup();
    }
  });

  test('multi-output disk build on vite 5.4.21 with the marker only in the FIRST output: written maps are clean', async () => {
    test.setTimeout(300_000);
    const app = prepareFixtureWith(toolchains[1][1](), 'html-late-sourcemap-marker');
    try {
      scaffold(app.dir);
      generate(app.dir);
      const prod = buildLane(app.dir, 'prod', { MULTI_OUTPUT: '1', LATE_OUTPUT: 'one' });
      expect(prod.status, `prod build failed:\\n${prod.output}`).toBe(0);
      expect(distText(app.dir, 'prod')).not.toContain('source-only-test-id');
    } finally {
      app.cleanup();
    }
  });

  /**
   * P2.2: a late generateBundle can also write the serialized `.map` asset as
   * BYTES (`new TextEncoder().encode(JSON.stringify(map))`). closeBundle must
   * decode, sanitize and re-encode a Uint8Array source, not just strings — on
   * rollup (Vite 5) the returned output shares the bundle, so a write:false
   * consumer gets clean maps too; on rolldown (Vite 8) the documented boundary
   * stands (returned output is the consumer's to scan), while disk files are
   * always cleaned.
   */
  for (const [label, toolchain] of toolchains) {
    const rolldown = label.includes('8.');

    test(`binary .map asset, write: false on ${label}: ${rolldown ? 'boundary — returned output may carry the marker' : 'the returned output is clean'}`, async () => {
      test.setTimeout(300_000);
      const app = prepareFixtureWith(toolchain(), 'html-late-sourcemap-marker');
      try {
        scaffold(app.dir);
        generate(app.dir);
        const result = runMaps(app.dir, { LATE_BINARY_MAP: '1' });
        expect(result.status, `build must succeed:\\n${result.output}`).toBe(0);
        const m = result.output.match(/MAPS maps=(\d+) marker=(\d+)/);
        expect(m !== null, `runner output:\\n${result.output}`).toBe(true);
        expect(Number(m![1]), 'at least one map must be inspected').toBeGreaterThan(0);
        if (!rolldown) {
          expect(Number(m![2]), `a binary .map source must be decoded, sanitized and re-encoded:\\n${result.output}`).toBe(0);
        }
      } finally {
        app.cleanup();
      }
    });

    test(`binary .map asset, disk build on ${label}: no marker in the written maps`, async () => {
      test.setTimeout(300_000);
      const app = prepareFixtureWith(toolchain(), 'html-late-sourcemap-marker');
      try {
        scaffold(app.dir);
        generate(app.dir);
        const prod = buildLane(app.dir, 'prod', { env: { LATE_BINARY_MAP: '1' } });
        expect(prod.status, `prod build failed:\\n${prod.output}`).toBe(0);
        expect(distText(app.dir, 'prod'), 'the marker must not reach the written .map files').not.toContain('source-only-test-id');
      } finally {
        app.cleanup();
      }
    });
  }
});

