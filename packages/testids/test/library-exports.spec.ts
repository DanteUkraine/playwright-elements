/**
 * A library build publishes what its entry exports - checked by importing it.
 *
 * Artifact text is a weak oracle for a package: a value can be present in the
 * bundle and still be unreachable, or absent from it while the export clause
 * survives. This suite builds the fixture in Vite library mode twice (strict
 * production and the `PE_TESTIDS=on` lane), imports the emitted module in the
 * test worker, and asserts the published names and their values - plus that the
 * stamp around the one value used as an ID is gone from production only.
 */

import { test, expect } from '@playwright/test';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildLane, generate, scaffold } from './strict-lanes';
import { prepareFixture } from './toolchain';

interface Artifact {
  readonly version: string;
  readonly defaults: { theme: string; locale: string };
  readonly greet: (name: string) => string;
  readonly subtitle: string;
  readonly caption: string;
  readonly title: string;
  readonly Badge: () => { props: Record<string, unknown> };
  readonly Heading: () => { props: Record<string, unknown> };
}

/** The one module a library build emits into `outDir`. */
const emittedModule = (dir: string, outDir: string): string => {
  const root = join(dir, outDir);
  expect(existsSync(root), `the ${outDir} lane emitted nothing`).toBe(true);
  const files = readdirSync(root, { recursive: true })
    .map((entry) => String(entry))
    .filter((entry) => /\.(?:m?js)$/.test(entry));
  expect(files.length, `expected one emitted module in ${root}, found ${files.join(', ')}`).toBe(1);
  return join(root, files[0]);
};

const load = async (file: string): Promise<Artifact> => {
  const module = (await import(pathToFileURL(file).href)) as { default?: Artifact } & Partial<Artifact>;
  const artifact = (module.Badge ? module : module.default) as Artifact | undefined;
  expect(artifact, `the emitted module in ${file} publishes nothing`).toBeDefined();
  return artifact as Artifact;
};

test('a library build publishes every export shape, and strips the stamp', async () => {
  test.setTimeout(180_000);
  const app = prepareFixture('library-mode-exports');
  try {
    scaffold(app.dir);
    generate(app.dir);

    const prod = buildLane(app.dir, 'prod', {});
    expect(prod.status, `production build failed:\n${prod.output}`).toBe(0);
    const strict = await load(emittedModule(app.dir, 'prod'));
    expect(strict.version).toBe('1.2.3');
    expect(strict.defaults).toEqual({ theme: 'dark', locale: 'en' });
    expect(strict.greet('world')).toBe('hi world');
    // Form 2 (`const subtitle` + `export { subtitle }`) and form 3 (`export
    // { caption } from './config'`) are the shapes that used to disappear.
    expect(strict.subtitle).toBe('Ready too');
    expect(strict.caption).toBe('Caption');
    // Form 4: the same module imports `title` as a stamp key and re-exports it
    // from `./config`. The import leaves with the stamp, the clause survives, and
    // the value is published - a name-based dangling net used to refuse the build.
    expect(strict.title).toBe('Ready');
    const heading = strict.Heading();
    expect(heading.props.className).toBe('heading');
    expect(Object.keys(heading.props)).not.toContain('data-testid');
    // The stamp around the published value is gone; the component is not.
    const rendered = strict.Badge();
    expect(rendered.props.className).toBe('badge');
    expect(Object.keys(rendered.props)).not.toContain('data-testid');

    const e2e = buildLane(app.dir, 'e2e', { PE_TESTIDS: 'on' });
    expect(e2e.status, `E2E build failed:\n${e2e.output}`).toBe(0);
    const kept = await load(emittedModule(app.dir, 'e2e'));
    expect(kept.caption).toBe('Caption');
    const stamped = kept.Badge();
    expect(stamped.props['data-testid']).toBe('Caption');
    // The E2E lane keeps the stamp, and the published value with it.
    expect(kept.title).toBe('Ready');
    expect(kept.Heading().props['data-testid']).toBe('Ready');
  } finally {
    app.cleanup();
  }
});
