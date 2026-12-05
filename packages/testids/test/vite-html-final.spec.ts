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
import { materializePackageLink, prepareToolchain, type FixtureApp } from './toolchain';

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
  const dir = mkdtempSync(join(tmpdir(), `pe-${basename(name)}-`));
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
const RUNNER = `
import { build } from 'vite';
// The attribute in NAME position inside a tag — the exact check published in
// docs/test_ids.md (valueless, valued, any case; not data-testid-other, not text).
const attr = /<[a-zA-Z][^>]*?\\sdata-testid(?=[\\s=/>])/i;
try {
  const out = await build({ build: { write: false, outDir: 'dist-mem' }, logLevel: 'silent' });
  const outputs = Array.isArray(out) ? out : [out];
  const hits = [];
  for (const o of outputs) {
    // rolldown-vite returns output as an array; rollup as a name -> chunk map.
    const entries = Array.isArray(o.output) ? o.output.map((c) => [c.fileName ?? '?', c]) : Object.entries(o.output);
    for (const [name, chunk] of entries) {
      const text = typeof chunk.source === 'string' ? chunk.source : typeof chunk.code === 'string' ? chunk.code : '';
      if (/\\.html?$/i.test(String(name)) && attr.test(text)) hits.push(String(name));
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
const attr = /<[a-zA-Z][^>]*?\\sdata-testid(?=[\\s=/>])/i;
const out = await build({ build: { write: false, outDir: 'dist-mem' }, logLevel: 'silent' });
const outputs = Array.isArray(out) ? out : [out];
let hit = 'no';
for (const o of outputs) {
  const entries = Array.isArray(o.output) ? o.output.map((c) => [c.fileName ?? '?', c]) : Object.entries(o.output);
  for (const [name, chunk] of entries) {
    const text = typeof chunk.source === 'string' ? chunk.source : typeof chunk.code === 'string' ? chunk.code : '';
    if (/\\.html?$/i.test(String(name)) && attr.test(text)) hit = String(name);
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
  const entryFixtures = ['html-commented-script', 'html-note-src-attribute', 'html-query-src-outside-include', 'html-textarea-script', 'html-inline-module-import'];
  for (const [label, toolchain] of toolchains) {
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
 * The consumer-side check published in docs/test_ids.md must detect the
 * attribute in NAME position: valueless (`<div data-testid id="root">`),
 * valued, and any case — while a longer name (`data-testid-other`) and a plain
 * text mention pass. The test reads the regex OUT of the doc, so the two can
 * never drift apart.
 */
test.describe('the documented consumer scan regex', () => {
  const DOC = resolve(__dirname, '../../../docs/test_ids.md');

  const documentedRegex = (): RegExp => {
    const text = readFileSync(DOC, 'utf8');
    const line = text.split('\n').find((l) => l.includes('test attribute reached'));
    expect(line, 'docs/test_ids.md must publish the consumer-side scan').toBeDefined();
    const match = line!.match(/&& (\/.*\/[a-z]*)\.test\(text\)/);
    expect(match, `the scan line must carry the attribute regex: ${line}`).toBeDefined();
    return eval(match![1]) as RegExp;
  };

  test('matches valueless, valued and mixed-case attribute uses', () => {
    const re = documentedRegex();
    expect(re.test('<div data-testid id="root">')).toBe(true);
    expect(re.test('<div data-testid="x">')).toBe(true);
    expect(re.test('<div DATA-TESTID>')).toBe(true);
    expect(re.test('<span data-testid />')).toBe(true);
    expect(re.test('<div class="a" data-testid="x" id="r">')).toBe(true);
  });

  test('ignores a longer attribute name, a text mention and an attribute value', () => {
    const re = documentedRegex();
    expect(re.test('<div data-testid-other="x">')).toBe(false);
    expect(re.test('<p>the data-testid attribute is reserved</p>')).toBe(false);
    expect(re.test('<div title="data-testid is reserved">')).toBe(false);
    expect(re.test('<div data-note="data-testid">')).toBe(false);
  });

  test('the OLD check (data-testid\\s*=) missed the valueless form the new one catches', () => {
    const re = documentedRegex();
    const html = '<div data-testid id="root">';
    expect(/data-testid\s*=/i.test(html)).toBe(false);
    expect(re.test(html)).toBe(true);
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
