/**
 * Manifest-driven strict-lane suite.
 *
 * Every fixture under `fixtures/` that ships an `expect.json` is built in both
 * lanes, served, and checked against its declared contract. The oracle is the
 * application's behaviour (visible text, page errors, attribute counts), not the
 * exit code of a build: exit 0 with a broken app is exactly the failure class
 * this suite exists to catch.
 */

import { test, expect, chromium, type Browser } from '@playwright/test';
import { createServer, type Server } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  buildLane,
  distText,
  generate,
  loadManifests,
  namesDiagnostic,
  scaffold,
  type BuildExpectation,
  type Manifest,
} from './strict-lanes';
import { prepareFixture } from './toolchain';

const fixtures = loadManifests();

let browser: Browser;

test.beforeAll(async () => {
  browser = await chromium.launch();
});

test.afterAll(async () => {
  await browser?.close();
});

interface Observation {
  readonly text: Record<string, string | null>;
  readonly attrs: Record<string, string | null>;
  readonly parity: Record<string, Record<string, string | null>>;
  readonly errors: string[];
  readonly stamped: number;
}

const visit = async (dir: string, outDir: string, manifest: Manifest): Promise<Observation> => {
  const root = join(dir, outDir);
  const server: Server = createServer((req, res) => {
    const rel = req.url === '/' ? 'index.html' : (req.url ?? '').split('?')[0];
    const full = join(root, rel);
    if (!existsSync(full)) {
      res.statusCode = 404;
      res.end();
      return;
    }
    res.setHeader(
      'content-type',
      full.endsWith('.js') ? 'text/javascript' : full.endsWith('.css') ? 'text/css' : 'text/html',
    );
    res.end(readFileSync(full));
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as { port: number }).port;
  const page = await browser.newPage();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  try {
    await page.goto(`http://127.0.0.1:${port}/`);
    await page.waitForLoadState('load');
    // The app must be mounted before a fixture interacts with it, otherwise a
    // click lands before React attached its handler and the state never moves.
    // A fixture whose app never mounts is a finding, not a reason to hang: the
    // bounded wait yields and the DOM expectations report the missing render.
    await page
      .waitForFunction(() => (document.getElementById('root')?.childElementCount ?? 0) > 0, undefined, { timeout: 10_000 })
      .catch(() => undefined);
    for (const action of manifest.expect.actions ?? []) {
      await page.click(action.click);
    }
    // Let React flush the state update before the DOM is read.
    await page.evaluate(
      () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
    );
    const text: Record<string, string | null> = {};
    const attrs: Record<string, string | null> = {};
    const parity: Record<string, Record<string, string | null>> = {};
    for (const selector of Object.keys(manifest.expect.text ?? {})) {
      const count = await page.locator(selector).count();
      text[selector] = count ? await page.locator(selector).first().textContent() : null;
    }
    for (const selector of Object.keys(manifest.expect.attributes ?? {})) {
      const count = await page.locator(selector).count();
      attrs[selector] = count ? await page.locator(selector).first().getAttribute('data-testid') : null;
    }
    for (const [selector, names] of Object.entries(manifest.expect.parity ?? {})) {
      const count = await page.locator(selector).count();
      const entry: Record<string, string | null> = {};
      for (const name of Object.keys(names)) {
        entry[name] = count ? await page.locator(selector).first().getAttribute(name) : null;
      }
      parity[selector] = entry;
    }
    const stamped = await page.evaluate(() => document.querySelectorAll('[data-testid], [data-pw]').length);
    return { text, attrs, parity, errors, stamped };
  } finally {
    await page.close();
    server.close();
  }
};

/**
 * Modules Vite really bundled, as recorded by the fixture's `module-graph-probe`.
 * Only fixtures that declare `absentFromGraph` need the probe.
 */
const readModuleGraph = (dir: string): string[] => {
  const file = join(dir, '.module-graph.json');
  expect(existsSync(file), 'a fixture declaring absentFromGraph must ship the module-graph probe').toBe(true);
  return JSON.parse(readFileSync(file, 'utf8')) as string[];
};

/**
 * The artifact without its HTML comments. A comment may name the attribute on
 * purpose (`<!-- For test IDs, data-testid is assigned by JSX. -->`): that is a
 * sentence, not an attribute, and the build must accept it. Everything else in
 * the artifact still has to be free of the name.
 */
const withoutComments = (text: string): string => text.replace(/<!--[\s\S]*?-->/g, '');

/**
 * Text a browser never parses as markup.
 *
 * The raw-text elements (`textarea`, `title`, `style`, `xmp`, `iframe`,
 * `noembed`, `noframes`, `noscript`) hold text, so a documentation sample that
 * spells the attribute inside one of them is not an attribute in the page.
 * `<plaintext>` has no end tag: everything after it is text, so it is cut at
 * the next `</body>` (or the end of the artifact). The scanner knows this; the
 * artifact check has to know it too, or it refuses the very page the browser
 * renders as text. `script` is excluded on purpose: JS chunks legitimately
 * contain the literal `<script>` string, and stripping from there would eat
 * real bundle content.
 */
const withoutTextContent = (text: string): string =>
  text
    .replace(
      /<(textarea|title|style|xmp|iframe|noembed|noframes|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi,
      '<$1></$1>',
    )
    .replace(/<plaintext\b[^>]*>[\s\S]*?(?=<\/body\b|$)/gi, '<plaintext>');

/**
 * The attribute used as an attribute, not mentioned as a word.
 *
 * A production artifact legitimately contains the name in copy, in an attribute
 * value (`title="data-testid is reserved"`) or in a `<textarea>` sample. What it
 * must never contain is an attribute use: `data-testid="x"` in HTML, a quoted key
 * in JS, or a selector.
 */
const USES_ATTRIBUTE = /data-testid\s*[=:]|["'`]data-testid["'`]/;

/**
 * The rest-exclusion pattern (`{ 'data-testid': _t, ...rest }`) legitimately
 * carries the quoted name as a destructuring binding KEY (identifier value);
 * that emits no attribute, so those occurrences are stripped before the use
 * check. An object-literal property (`{ 'data-testid': 'x' }`) is a real
 * attribute write and is NOT stripped.
 */
const KEY_POSITION_NAME = /([{,]\s*)["'`]data-testid["'`]\s*:\s*[A-Za-z_$][\w$]*/g;

const assertLane = (
  lane: string,
  result: { status: number; output: string },
  expected: BuildExpectation,
): void => {
  if (expected.build === 'ok') {
    expect(result.status, `${lane} build failed:\n${result.output}`).toBe(0);
    return;
  }
  if (result.status === 0) {
    // A successful build is only acceptable when the contract allows it, and
    // then behaviour parity below has to hold.
    expect(expected.build, `${lane} build succeeded, but the contract requires a diagnostic`).toBe('ok-or-error');
    return;
  }
  const codes = 'codes' in expected ? (expected.codes ?? []) : [];
  expect(codes.length, `${lane} build failed without an expected diagnostic code:\n${result.output}`).toBeGreaterThan(0);
  expect(
    namesDiagnostic(result.output, codes),
    `${lane} build must report one of ${codes.join(', ')} with file:line:col:\n${result.output}`,
  ).toBe(true);
};

for (const { name, manifest } of fixtures) {
  test(`${name} - ${manifest.title}`, async () => {
    if (manifest.status === 'known-defect') {
      // Expected to fail until the defect is fixed; flips the suite red once it
      // passes, so the manifest cannot silently stay out of date.
      test.fail(true, `${manifest.defect ?? 'known defect'}: ${manifest.reason ?? ''}`);
    }
    test.setTimeout(180_000);

    const app = prepareFixture(name);
    try {
      scaffold(app.dir);
      // A fixture whose declarations the CLI itself rejects (exit 2) runs
      // Vite separately from generate on purpose: the strict build must
      // refuse independently of the CLI.
      if (manifest.expect.generate !== 'skip') generate(app.dir);

      const prod = buildLane(app.dir, 'prod', {});
      // The probe rewrites its dump per build, so read the production graph
      // before the E2E lane overwrites it. Only fixtures that assert on the
      // graph ship the probe.
      const prodGraph = manifest.expect.absentFromGraph?.length ? readModuleGraph(app.dir) : [];
      const e2e = buildLane(app.dir, 'e2e', { PE_TESTIDS: 'on' });
      assertLane('production', prod, manifest.expect.prod);
      assertLane('e2e', e2e, manifest.expect.e2e ?? { build: 'ok' });

      const prodArtifact = prod.status === 0 ? withoutTextContent(withoutComments(distText(app.dir, 'prod'))) : '';
      expect(USES_ATTRIBUTE.test(prodArtifact.replace(KEY_POSITION_NAME, '$1')), 'production artifact must carry no test attribute use').toBe(false);
      for (const marker of manifest.expect.forbiddenInProd ?? []) {
        expect(prodArtifact, `production artifact must not contain "${marker}"`).not.toContain(marker);
      }
      for (const marker of manifest.expect.requiredInProd ?? []) {
        expect(prodArtifact, `production artifact must contain "${marker}"`).toContain(marker);
      }

      if (prod.status === 0 && manifest.expect.oracle !== 'build') {
        for (const entry of manifest.expect.absentFromGraph ?? []) {
          expect(prodGraph, `"${entry}" must not be in the production module graph`).not.toContain(entry);
        }
        const view = await visit(app.dir, 'prod', manifest);
        expect(view.stamped, 'production DOM must carry no test attribute').toBe(0);
        expect(view.errors, 'production must not raise page errors').toEqual([]);
        for (const [selector, expected] of Object.entries(manifest.expect.text ?? {})) {
          expect(view.text[selector], `production text of "${selector}"`).toBe(expected);
        }
        for (const [selector, names] of Object.entries(manifest.expect.parity ?? {})) {
          for (const [name, expected] of Object.entries(names)) {
            expect(view.parity[selector]?.[name], `production ${name} of "${selector}"`).toBe(expected);
          }
        }
      }

      if (e2e.status === 0 && manifest.expect.oracle !== 'build') {
        const view = await visit(app.dir, 'e2e', manifest);
        if (manifest.expect.e2eErrors?.length) {
          // The lane that keeps the stamp is where the temporal dead zone shows
          // up; production refuses the build instead of rendering a page that
          // would throw here.
          for (const fragment of manifest.expect.e2eErrors) {
            expect(view.errors.join('\n'), `the E2E lane must raise ${fragment}`).toContain(fragment);
          }
        } else {
          expect(view.errors, 'the E2E lane must not raise page errors').toEqual([]);
        }
        for (const [selector, expected] of Object.entries(manifest.expect.text ?? {})) {
          expect(view.text[selector], `E2E text of "${selector}"`).toBe(expected);
        }
        for (const [selector, expected] of Object.entries(manifest.expect.attributes ?? {})) {
          expect(view.attrs[selector], `E2E attribute of "${selector}"`).toBe(expected);
        }
        for (const [selector, names] of Object.entries(manifest.expect.parity ?? {})) {
          for (const [name, expected] of Object.entries(names)) {
            expect(view.parity[selector]?.[name], `E2E ${name} of "${selector}"`).toBe(expected);
          }
        }
      }
    } finally {
      app.cleanup();
    }
  });
}
