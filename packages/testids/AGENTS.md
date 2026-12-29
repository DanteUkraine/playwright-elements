# AGENTS.md — `@playwright-elements/testids`

The standalone, zero-dependency test-ID package. Read this before changing anything under
`packages/testids/`; the root `AGENTS.md` still applies.

## What 2.0 is

One declaration form per lane, one CLI verb pair, one transform, seven adapters. 1.x's builder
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
| `/vite` | `testIdsPlugin()` — macro mode; options `registry` and `forward` |
| `/esbuild` | `testIdsPlugin()` over the same transform, typed structurally; options `lane`, `registry` and `forward` |
| `/next` | `withTestIds(config, options)` — wraps a Next.js config: Turbopack and webpack rules, the lane flag, one analysis per build cached for the loader, the `next dev` project; options `lane`, `registry`, `forward`, `root` |
| `/webpack` | `TestIdsWebpackPlugin` — runs the analysis at `beforeRun`/`watchRun`, appends `module.rules` entries; `/webpack/loader` — the loader for manual wiring, runs its own analysis on first load when standalone; options `lane`, `registry`, `forward`, `root` |
| `/rsbuild` | `pluginTestIds(options)` — two `api.transform` descriptors (flag swap + module transform), `api.onBeforeBuild` analysis; options `lane`, `registry`, `forward`, `root` |
| `/nuxt` | the Nuxt module (default export, classic function format) — `vite:extendConfig` appends the Vite plugin, `webpack:config` appends the webpack loader rules; options `lane`, `registry`, `forward` |
| `/angular` | `testIdsPlugin(options)` — the esbuild plugin re-exported with Angular-specific option types; options `lane`, `registry`, `forward` |
| CLI | `generate-registry generate \| check` |

`peerDependencies` is `typescript` only, and it is optional. `vite`, `esbuild`, `next`, `webpack`,
`@rsbuild/core`, `nuxt` and `@angular-devkit` must never appear there: the adapters are typed
against the hook shapes, not the packages.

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
                    forward, render-stamps, emit, header, diagnostics, tsload, resolve
  vite/             the Vite adapter (index.ts) and the shared transform (macro.ts), plus
                    the pure helpers it splits into (maps, html, paths, ...) and the node-only
                    glue the bundler adapters share (analysis.ts: lane precedence, registry
                    path, module-path tests, registry-import refusal, analysis cache)
  esbuild/          the esbuild adapter over ../vite/macro and ../vite/project
  next/             the Next.js adapter: withTestIds (index.ts), its loader, the transform
                    cache the loader reads, the per-module transform both share, and the
                    project next dev keeps between edits (dev.ts)
  webpack/          the webpack adapter: plugin (index.ts + plugin.ts), loader (loader.ts),
                    options and shared types; the loader caches its own analysis at module level
  rsbuild/          the Rsbuild adapter: pluginTestIds (index.ts), options and structural types;
                    analysis cached at module level, as the webpack loader caches its own
  nuxt/             the Nuxt adapter: the module function (index.ts), options and structural
                    types; wraps the Vite plugin and the webpack loader
  angular/          the Angular adapter: the esbuild plugin re-exported with Angular-specific
                    option types (index.ts + options.ts)
```

The analysis (`cli/stamps.ts`), the DOM-write scan (`cli/dom-writes.ts`) and the transform
(`vite/macro.ts`) know nothing about a bundler or a framework: `test/ci/check-subpath-purity.sh`
loads each adapter and fails if it pulls a `vite`, `esbuild`, `react`, `@vitejs` or `next` module.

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
- **The README is the contract, and it is frozen.** `test/readme.contract.md` is the same bytes,
  and `npm run ci:check-readme-identity` compares them: an edit to the README has to edit the
  snapshot in the same commit, so a contract change is visible in the diff instead of arriving
  inside a code change. `node test/ci/check-readme-identity.mjs <brief>` checks the README
  against a brief that carries the Appendix A markers.
- **A path assertion compares `pathKey`, not `path.resolve`.** Every id this package hands to a
  bundler, and every id it compares, goes through `src/vite/paths.ts` (native realpath, posix
  separators, 8.3 names resolved). A test that builds its expectation with `path.resolve` passes on
  Linux and fails on Windows, where the same file is spelled with backslashes and a different drive
  case: that is exactly how the lane-flag specs went red on `windows-latest`.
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
React. `test/adapter-next.spec.ts` builds a Next.js app with Turbopack and webpack, serves it and
reads it in a browser; its toolchain is installed outside `node_modules` (`os.tmpdir()`, or
`PE_TESTIDS_TOOLCHAIN_CACHE`), because a module under a `node_modules` path is a dependency to
Turbopack and to the analysis. `test/cli-generate.spec.ts` runs the shipped bin (`lib/cli/generate-registry.js`) against
temp projects.

The four task guides live in `docs/`: `declarations.md` (what a declaration is and the path and
key rules), `build.md` (mode, lane, the `PE_TESTIDS` matrix and what ships), `cli.md` (the
generator, its flags and exit codes) and `migration-v2.md` (a 1.x tree to 2.0). The package README
is the contract; these guides explain it, so a change lands in both or in neither.

## Diagnostics

Every code carries `file:line:col` and a fix in one line. The catalogue is fixed: a new code is
a new public name, and `check-docs-coverage` fails when one is undocumented.

| Code | Meaning |
|---|---|
| `MACRO_NON_DOM`, `MACRO_NOT_LAST`, `MACRO_ALIAS`, `MACRO_SHADOWED`, `MACRO_MULTIPLE`, `MACRO_CALL_POSITION` | the stamp is in an unsupported position |
| `MACRO_PATH_NOT_LITERAL`, `MACRO_INVALID_PATH`, `MACRO_NO_ARGUMENTS`, `MACRO_TOO_MANY_ARGUMENTS` | the path is not a well-formed literal |
| `MACRO_KEY_FORM`, `MACRO_KEY_TYPE`, `MACRO_KEY_BINDING` | the key is not a string-typed binding live at the stamp |
| `MACRO_RUNTIME_IMPORT`, `MACRO_REGISTRY_IMPORT`, `MACRO_OUT_OF_PROJECT`, `MACRO_SCRIPT_MODULE` | app code pulled the runtime or the registry into a bundle, or the stamp is outside every tsconfig, or, on Next.js, in a `.js` module |
| `UNRESOLVED_STAMP_IMPORT` | a `stampId` call the generator cannot prove is this package's: the path would be missing from the registry while `check` stayed green |
| `UNRESOLVED_FORWARD` | a `forward` entry (`--forward` on the CLI) names a module or an export the project cannot resolve |
| `RAW_ATTRIBUTE`, `UNSAFE_SPREAD` | a hand-written attribute (JSX, `setAttribute`, `dataset`, a markup string), or an unwrapped opaque spread |
| `RETAINED_ATTRIBUTE`, `RETAINED_TEST_ID`, `UNANALYZED_MODULE` | a production artifact still carries the attribute, a value, or a module the scan could not read |
| `DUPLICATE_PATH`, `DUPLICATE_VALUE`, `DUPLICATE_KIND`, `LEAF_AND_GROUP` | the registry cannot be generated unambiguously |
| `LEGACY_DECLARATION`, `DECLARATION_GRAMMAR`, `DECLARATION_PATH`, `DECLARATION_TYPE`, `DECLARATION_SCOPE`, `DUPLICATE_OPTION`, `UNKNOWN_OPTION` | 1.x declarations still in the tree, with the grammar they must become |
| `OUT_OF_DATE`, `UNOWNED_OUTPUT`, `UNSAFE_OUTPUT`, `PATH_OUTSIDE_ROOT`, `OUTPUT_LOCKED` | the writer refused, or `check` found drift |
| `ARGUMENTS`, `UNKNOWN_OPTION`, `NO_SOURCES`, `SYNTAX`, `TSCONFIG`, `TYPESCRIPT_MISSING`, `IO` | the CLI could not start the analysis |

## CLI contract

`generate-registry generate | check`, flags `--project`, `--out`, `--format`, `--forward`,
`--version`, `--help`. Exit codes: `0` success, `1` drift (`check` only), `2` arguments,
declarations or an incomplete migration, `3` I/O or lock. Diagnostics go to stderr as
`file:line:col [CODE] message` (or a JSON array with `--format json`); data goes to stdout.
Only the CLI writes the generated module: `check` never writes, and `generate` refuses to
overwrite an input file (it compares inodes).
