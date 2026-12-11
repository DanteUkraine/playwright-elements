# AGENTS.md — `@playwright-elements/testids`

The standalone, zero-dependency test-ID package. Read this before changing anything under
`packages/testids/`; the root `AGENTS.md` still applies.

## What 2.0 is

One declaration form per lane, one CLI verb pair, one transform, two adapters. 1.x's builder
(`sid`, `factory`, `bareFactory`, `ns`, `unsafeId`), its declarative API (`defineTestId`,
`defineTestIdScope`), its helpers (`createStrippableAttribute`, `createTestIds`, `quote`,
`testIdValue`, `testId*Selector`) and the `/builder`, `/registry`, `/selectors` subpaths are
**deleted**. Do not re-add a name; the surface is frozen by `test/purity.spec.ts`.

## Published surface

| Entry | Contents |
|---|---|
| `.` | `/stamp` + `/strippable` |
| `/stamp` | `stampId`, `stampProps`, three stamp selectors, the codec, duplicate probes, the constants, `TestId` / `StampKeyArgument` / `ParsedStamp` |
| `/strippable` | `omitTestIdAttribute`, `testIds`, `TEST_IDS_ENABLED` |
| `/macro` | ambient `testIdProps` (types only; `src/macro.ts` exports nothing at run time) |
| `/vite` | `testIdsPlugin()` — macro mode, `registry` is the only option |
| `/esbuild` | `testIdsPlugin()` over the same transform, typed structurally |
| CLI | `generate-registry generate \| check` |

`peerDependencies` is `typescript` only, and it is optional. `vite` and `esbuild` must never
appear there: the adapters are typed against the hook shapes, not the packages.

## Layout

```
src/
  stamp.ts          the codec, the path/key validators, every read helper
  strippable.ts     omitTestIdAttribute, testIds, TEST_IDS_ENABLED
  attribute.ts      the attribute constant
  macro.ts          the ambient testIdProps declaration (/macro)
  analyze/          the 1.x declaration analysis (declarations, legacy-value, model);
                    only LEGACY_DECLARATION needs it
  cli/              node-only: program, scan, stamps (analyzer), stamp-calls, dom-writes,
                    render-stamps, emit, header, diagnostics, tsload, resolve
  vite/             the Vite adapter (index.ts) and the shared transform (macro.ts), plus
                    the pure helpers it splits into (prove, expand, maps, html, paths, ...)
  esbuild/          the esbuild adapter over ../vite/macro
```

The analysis (`cli/stamps.ts`), the DOM-write scan (`cli/dom-writes.ts`) and the transform
(`vite/macro.ts`) know nothing about a bundler or a framework: `test/ci/check-subpath-purity.sh`
loads each adapter and fails if it pulls a `vite`, `esbuild`, `react` or `@vitejs` module.

## Invariants that have already broken once

- **One header.** `cli/header.ts` owns the generated module's first line; `cli/model.ts`
  re-exports it. Two copies drifted, and the analyzer silently stopped recognising the file the
  CLI wrote.
- **One declaration form per path, project-wide.** The JSX stamp and `stampId(...)` feed one
  table (`cli/program.ts`), so a path declared in both is `DUPLICATE_PATH`.
- **`omitTestIdAttribute(props)` is pinned by the adapter**, not by its runtime default: a
  browser bundle has no `process.env`, so the helper would forward the attribute it exists to
  remove.
- **A build strips whatever `--mode` says.** `PE_TESTIDS=on` is the only way to keep attributes
  in a build; `PE_TESTIDS=off` strips in dev. The four-cell grid is a test
  (`test/adapter-macro.spec.ts`), not a claim.
- **The artifact scan is the last line of defence, not the first.** `setAttribute('data-testid',
  …)`, `dataset.testid = …` and markup strings are refused at analysis time (`RAW_ATTRIBUTE`).

## Commands

```bash
npm run build --workspace @playwright-elements/testids
npm run test:unit --workspace @playwright-elements/testids   # the package suite
npm run test:types
npm run ci:check-all
```

`npx playwright test test/adapter-macro.spec.ts` builds a real Vite app (React) and drives a
browser; `test/adapter-esbuild.spec.ts` drives the esbuild adapter's hooks on a fixture with no
React. `test/cli-generate.spec.ts` runs the shipped bin (`lib/cli/generate-registry.js`) against
temp projects.

## CLI contract

`generate-registry generate | check`, flags `--project`, `--out`, `--attribute`, `--format`,
`--version`, `--help`. Exit codes: `0` success, `1` drift (`check` only), `2` arguments,
declarations or an incomplete migration, `3` I/O or lock. Diagnostics go to stderr as
`file:line:col [CODE] message` (or a JSON array with `--format json`); data goes to stdout.
Only the CLI writes the generated module: `check` never writes, and `generate` refuses to
overwrite an input file (it compares inodes).
