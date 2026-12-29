# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## @playwright-elements/testids [2.2.0-rc1] - 2026-12-29

### ✨ Added

- `@playwright-elements/testids/webpack`: a webpack 5 loader and plugin over
  the shared macro transform. `TestIdsWebpackPlugin` runs the whole-project
  analysis at `beforeRun`/`watchRun` (fails with `file:line:col` on
  diagnostics) and appends two `module.rules` entries — one for project
  sources, one for the lane flag module — passing the analysis to the loader
  through `options.__analysis`. The loader (`/webpack/loader`) transforms
  each module with the shared transform, swaps `lib/flag.js` for the lane's
  constant variant, and refuses registry imports; used standalone it runs its
  own analysis on first load, cached at module level keyed by
  root+registry+lane+forward. Lane detection: `lane` option, then
  `PE_TESTIDS`, then webpack `mode` (`development` keeps, `production`
  strips). Typed structurally — no `webpack` dependency. Rspack's
  webpack-compatible loader API works with the same loader.
- `@playwright-elements/testids/rsbuild`: `pluginTestIds(options)` returns an
  Rsbuild plugin that registers two `api.transform` descriptors
  (`enforce: 'pre'`): one swaps `lib/flag.js` for the lane's constant
  variant, the other rewrites project modules with the shared transform and
  refuses registry imports. `api.onBeforeBuild` runs the whole-project
  analysis; the transform also triggers it lazily. Analysis is cached at
  module level keyed by root+registry+lane+forward. Lane detection: `lane`
  option, then `PE_TESTIDS`, then Rsbuild's `action` (`dev` keeps, `build`
  strips). Typed structurally — no `@rsbuild/core` dependency.
- `@playwright-elements/testids/nuxt`: a Nuxt module in the classic function
  format (no `@nuxt/kit` import). For Vite builds (Nuxt 3+ default) the
  `vite:extendConfig` hook appends the existing Vite plugin; for webpack
  builds the `webpack:config` hook appends the webpack adapter's loader
  rules. Options are read from inline module options, then the `testIds` key
  of the Nuxt config, then defaults; inline wins. Typed structurally — no
  `nuxt` dependency.
- `@playwright-elements/testids/angular`: the esbuild plugin re-exported with
  Angular-specific option types and setup documentation. Angular 17+ builds
  with esbuild; the adapter forwards `lane`/`registry`/`forward` to the
  esbuild adapter's `testIdsPlugin`. Documents the
  `@angular-builders/custom-esbuild` wiring path and the Angular-specific
  lane concern (`ng serve` needs `lane: 'keep'` or `PE_TESTIDS=on`). Typed
  structurally — no `esbuild` or `@angular-devkit` dependency.

## @playwright-elements/testids [2.1.1] - 2026-12-28

All of these are in the Vite adapter; the generator and the other adapters are unchanged.

### 🐛 Fixed

- The whole project was analysed again for every module the scan does not list. A `*.test.*` or
  `*.spec.*` file is never listed, so under Vitest each `.test.tsx` cost one full analysis, and so
  did each module no tsconfig includes. The project is now analysed again only for a module that
  joins it, or one whose file changed. Twelve test files of a project of 2,100 modules went from 13
  analyses and 117 s to one analysis and 8 s.
- Under Vitest, a test file whose mocks write `data-testid` or spread their props was refused as
  `RAW_ATTRIBUTE` or `UNSAFE_SPREAD` and did not load. A test file that is served is now spared those
  two; a stamp in it is still refused, and a build that bundles one still judges it whole.
- A stamp in a directory linked into the project was refused as `DUPLICATE_PATH` with itself, in
  `vite build` and `vite dev` alike. A file the tsconfigs list by two paths is still refused, as
  `generate-registry` refuses it.
- A module that another plugin changed before `testIdsPlugin()` read it cost an analysis on every
  request. A stamp in such a module is still `MACRO_OUT_OF_PROJECT`, and the refusal now gives the
  fix: list `testIdsPlugin()` before that plugin.
- In `vite dev`, a module saved or created while a tsconfig could not be read (saved half-way)
  dropped the project analysis, and every stamp was refused as `MACRO_OUT_OF_PROJECT`, some of them
  even after the tsconfig was whole again. The last analysis now stays, and the refusal of the
  module that did change gives the tsconfig's own error.
- In `vite dev`, a refused module stayed refused when the cause was fixed in another file: the
  tsconfig that did not include it or lacked a `paths` entry, the type of its key, a second
  declaration of its path. It took an edit of the module or a restart. The plugin now looks at the
  project on disk before it refuses.

---

## @playwright-elements/testids [2.1.0] - 2026-12-22

### ✨ Added

- A tag the type checker types as tag names only (`headingTag: 'h1' | 'h2'`, or a type parameter
  constrained to them) takes a stamp, which 2.0.1 refused as `MACRO_NON_DOM`. With the stamp, its
  other spreads are judged as on any DOM element: an opaque one is `UNSAFE_SPREAD` until it goes
  through `omitTestIdAttribute`. Without a stamp it is judged as 2.0.1 judged it, as a component.
- `@playwright-elements/testids/next`: `withTestIds(config, options)` wraps a Next.js config.
  `next build` (Turbopack or webpack) and `next dev` run the shared transform, the lane flag is
  pinned in the server and the browser bundle, and the package joins `transpilePackages`. The
  project is analysed once per build, when Next.js evaluates the config, and the loader its worker
  processes run applies the cached result; in `next dev` the process that evaluated the config
  analyses an edited module against the project it holds. Options: `lane`, `registry`, `forward`,
  `root`; a config typed as Next.js's `NextConfig` keeps its type. Next.js compiles JSX in a `.js`,
  `.mjs` or `.cjs` module too, so the adapter holds that JSX to a `.jsx` module's rules and refuses
  a stamp there, the new `MACRO_SCRIPT_MODULE`: `generate-registry` reads stamps from `.tsx` and
  `.jsx` modules only. A module a Turbopack rule names anew with `as` (svgr's `*.svg` as `*.js`) is
  judged as one no tsconfig includes; a rename that adds extensions to the name of a project
  module the adapter reads (a rule's `as`, or `turbopackAs` on an import) is refused, and so is
  the generated registry renamed so. `registry` may omit the extension. Built in CI with Next.js
  16.4.6, both bundlers and both lanes, an App Router and a Pages Router page, and `next dev`.
- Forwarding components: `forward` on the Vite, esbuild and Next.js adapters and `--forward` on
  `generate-registry` name, as `<module>#<export>`, the components that pass a stamp on to the
  one element they render. A stamp on such a component is accepted; the component is matched by
  symbol, through imports, re-exports and a `const` that copies it, and by type identity, so
  another component with the same name and an unrelated type is still `MACRO_NON_DOM`; one held
  under another type (`memo(Link)`, a `let` typed `any`) is judged as any component. A relative entry is
  resolved from the tsconfig's directory everywhere, so the plugins and the generator take the
  same entries. An entry the project cannot resolve is the new `UNRESOLVED_FORWARD`. In a module a
  tsconfig includes, every other spread on a forwarder is judged as one on a DOM element, with or
  without a stamp: an opaque one is `UNSAFE_SPREAD` until it goes through `omitTestIdAttribute`,
  because the component puts it on an element the analysis may never read. A module no tsconfig
  includes resolves no tag, so there, while `forward` names a component, an opaque spread on any
  component the module does not declare and name only as a JSX tag or in a type (a rule on
  names: a value handed on without its name is not seen) is `UNSAFE_SPREAD`, and the
  refusal says to add the module to a tsconfig, where
  `omitTestIdAttribute` is recognized, or enumerate the props; without `forward` such a module is
  judged as 2.0.1 judged it.

### 🐛 Fixed

- One esbuild plugin instance in two builds at once (or two contexts) kept one build's state for
  both: a build could rewrite a module by the other's analysis, and judge a registry import
  against the other build's registry path, so a module that imports its own build's registry
  loaded. Each build now keeps its own.
- The esbuild adapter handed esbuild a rewritten module whose lines had moved (the runtime import
  added in the keeping lane, a multi-line stamp removed in the stripping one), and esbuild has no
  source map for it, so a location it reported there was off by a line or more. Every line now
  keeps its number.
- The Vite and esbuild adapters judged a module saved with a byte-order mark by text other than
  the one the TypeScript program read, so they judged it as one no tsconfig includes: its stamps
  were `MACRO_OUT_OF_PROJECT`, and a keyed one `MACRO_ANALYSIS`. Both now drop the mark first;
  Next.js hands the loader the text without it.
- `generate-registry` answered an argument error in text whatever `--format` said, with the usage
  after it: an unknown command or option, and a malformed `--forward` entry. Under `--format json`
  it is now one `ARGUMENTS` entry in the JSON array on stderr, as every other diagnostic is; text
  keeps the usage, and an unknown command now has its `cli [ARGUMENTS]` line before it.
- The E2E lane imported the stamp runtime at the top of a module, ahead of a `'use client'`
  directive, which turned a client component into a server one. The import now follows the
  module's directives.
- `docs/build.md` said an opaque spread fails only on an element with a stamp; it fails on every
  plain lowercase tag (`<div>`, not `<motion.div>`), stamped or not, as the README says.
- In a module no tsconfig includes, the refusal of an opaque spread offered
  `{...omitTestIdAttribute(props)}` as the fix, which is recognized only in a module the build
  analysed, so following it gave the same refusal. It now says to enumerate the props or add the
  module to a tsconfig.

---

## @playwright-elements/testids [2.0.1] - 2026-12-15

### 🐛 Fixed

- The Vite adapter's build time grew with the square of the project: for every module it validated
  all stamps of the project again and rebuilt the list of their values, and the artifact scan then
  searched each emitted file once per value. The uniqueness check now costs what the module
  declares, the list is built once per scan, and a file is read in one pass. A build of 2,000
  components with 6,000 stamps went from 22.5 s to 4.8 s. Diagnostics and output are unchanged.

---

## playwright-elements [2.0.0] - 2026-12-14

The first stable release of this surface. `1.21.0-rc1` and `1.21.0-rc2` did reach the registry, but
only under the `rc` tag: `latest` has stayed on `1.20.0`. They described these deletions as a
*minor*, and a minor cannot hold them — under a `^1` range a plain `npm update` would take eighteen
exports and two subpaths out of a consumer's tree. The stable line therefore starts at 2.0.0;
`1.21.0` will never be published.

### 💥 Breaking changes

Removed from the root entry point (present in the published `1.20.0`), eighteen values in total:
`sid`, `factory`, `bareFactory`, `ns`, `unsafeId`, `isIdFactory`, `assertNoPrefixCollisions`,
`createStrippableAttribute`, `createTestIds`, `testIdValue`, `testIdProps` as a runtime function,
the four `testId*Selector` helpers, `$byTestIdPrefix`, `$byTestIdContaining` and
`$byTestIdEndingWith`. Removed from the `exports` map: `./testIds/builder` and `./testIds/selectors`.
The types `IdFactory` and `StrippableAttribute` go with them.

### 🔧 Changed

- **Dependency:** `@playwright-elements/testids` is `^2.0.0`. Publishing this package before the
  testids release leaves a range nobody can install, so the tag order is testids, then this — and
  `publish.yml` now refuses the second publish until `npm view` resolves the dependency.
- `setTestIdAttribute` keeps one honest scope: it syncs `$byTestId` with Playwright's own
  `use.testIdAttribute`. Stamps always write `data-testid`; a project that configures another
  attribute for its own selectors is not stamping its elements.

---

## playwright-elements [1.21.0-rc1] - 2026-12-10

### 💥 Breaking changes

The root package follows `@playwright-elements/testids@2.0.0-rc1`, which deletes the 1.x
declaration API. Nothing in `playwright-elements` re-adds it:

- `sid`, `factory`, `bareFactory`, `ns`, `unsafeId`, `defineTestId`, `defineTestIdScope`,
  `createStrippableAttribute`, `createTestIds`, `quote`, `testIdValue` and the
  `testId*Selector` helpers are **gone from the root entry point** as well.
- `testIdProps` is no longer an exported function: it is the macro (`/macro` in the package,
  nothing at run time here).
- `$byTestId` is exact-only; the prefix/contains/ends-with variants were the 1.x selector API.

### 🔧 Changed

- **Dependency:** `@playwright-elements/testids` is `^2.0.0-rc1`. The root re-exports the
  package's survivors through `./testIds/stamp`, `./testids` (zero-dependency entry) and the
  main entry (`stampId`, `stampProps`, the three stamp selectors, `omitTestIdAttribute`,
  `testIds`, `TEST_IDS_ENABLED`, `$byTestId`, `setTestIdAttribute`, `getTestIdAttribute`).
- **Removed:** the orphan `src/testIds/index.ts` barrel. Nothing imported it: the main entry
  pulls the three modules directly and `./testids` re-exports the package.

---

## @playwright-elements/testids [2.0.0] - 2026-12-14

### 💥 Breaking changes

- `generate-registry --attribute` is gone: the adapters and `stampProps` always write
  `data-testid`, so a registry that named another attribute described a DOM the stamps never
  produce. The generated `testIdAttribute` is a constant. The flag now exits 2 (`ARGUMENTS`).
- `omitTestIdAttribute(props, attribute?, strip?)` gains its third parameter — the lane the build
  chose. It was already being written into the call by both adapters and ignored by the helper, so
  a build where `process.env` is not defined at all - the esbuild adapter, or any bundler with no
  `define` - kept the attribute of every spread whose stamp it had just stripped. A `vite build`
  was never affected: Vite folds `NODE_ENV` to `production` for every mode, `staging` included.
- **Runtime mode strips in the browser by default.** `TEST_IDS_ENABLED` read `process.env` through
  an alias, which no bundler can fold: a `vite build` of a template app (no plugin) shipped
  `data-testid` to production, and `PE_TESTIDS=off` had no effect there because a browser has no
  environment. The two inputs are now read as literal `process.env.PE_TESTIDS` and
  `process.env.NODE_ENV` expressions, so the lane a bundle gets is the one its bundler folded.
  When neither is known - a browser artifact with no `define` at all - the answer is now "strip";
  Node (tests, SSR, the CLI) still enables.
- `peerDependencies.typescript` is `>=5.0.0 <7.0.0`. TypeScript 7 is the native compiler and
  ships without `ScriptKind`/`ScriptTarget`; the CLI now says so in one diagnostic
  (`TYPESCRIPT_MISSING`) instead of throwing `Cannot read properties of undefined (reading 'TSX')`.

### ✨ Added

- `lib/flag.{strip,keep}.js`: the lane as a module. Both adapters resolve the package's own
  `./flag` import to the constant, so the lane reaches a bundle in every output format and in
  library builds, with no `process.env` in sight. A project with no adapter folds
  `process.env.PE_TESTIDS` / `process.env.NODE_ENV` through its own `define`; the module names both
  literally, which is what makes that work.
- `UNRESOLVED_STAMP_IMPORT`: a `stampId` call the generator cannot prove is this package's. Before,
  such a call was skipped silently and `check` stayed green over a registry that lacked the path.
- `testIdsPlugin({ lane })` on the esbuild adapter. esbuild hands a plugin no `command`, so
  `esbuild --serve` was the same build as `esbuild` and stripped the test IDs a dev loop needs.
  The option is read once when the build starts and wins over `PE_TESTIDS` in both directions.
- A fallback scan with no tsconfig now says what it did not scan.

### 🐛 Fixed

- `stampId` reached through a local barrel (or any re-export chain) is a declaration again: the
  call is proved through the checker, not by matching the import text.
- Stamps in `.mts`/`.cts` modules are scanned; the file loop dropped them after the directory walk
  had accepted them.
- A previously generated module at another path is no longer a `DUPLICATE_PATH` against the
  generator's own output: any file carrying the generator header is skipped.
- The transform emits a source map when an edit moves a line, instead of claiming `map: null` for
  text whose line numbers changed. When the edit stays on one line it still answers `null`, which
  is then the truth.
- `check` no longer reports drift on a CRLF checkout of an unchanged registry, and the repository
  ships `.gitattributes` to keep the working tree LF.
- The parse-error path prints `cli [ARGUMENTS] message` like every other diagnostic, instead of a
  bare prefix.

---

## @playwright-elements/testids [2.0.0-rc1] - 2026-12-10

### 💥 Breaking changes

`@playwright-elements/testids` 2.0 is the macro lane only. One declaration form, one plugin call,
one CLI verb pair, and no bundler in the core.

**Deleted, not renamed** — the survivors already cover each one:

| 1.x | 2.0 |
|---|---|
| `sid`, `factory`, `bareFactory`, `ns`, `unsafeId`, `defineTestId`, `defineTestIdScope` | `stampId` (code) or `{...testIdProps('p')}` (JSX) |
| `testIdValue(id)` | `testIds.value(id)` |
| `createStrippableAttribute`, `createTestIds`, `quote` | `testIds` |
| `testIdSelector`/`testIdPrefixSelector`/`testIdContainsSelector`/`testIdEndsWithSelector` | `stampSelector`, `stampExactSelector`, `stampFamilySelector` |
| `testIdsPlugin({ macro: true, strip: 'strict' })` | `testIdsPlugin()` |
| the `/builder`, `/registry`, `/selectors` subpaths | removed — the generated module imports `/stamp` only |
| the `migrate` and `discover` CLI verbs, `--macro`, `--no-selectors` | `generate-registry generate` / `check` |

**Kept unchanged:** the `data-testid` attribute, the `pe1.` value format, `PE_TESTIDS`
precedence, `omitTestIdAttribute(props)`, `stampId`/`stampProps`/`parseStampValue`, the
diagnostic codes, and every `pe1.` selector helper.

### ✨ Added

- **`/macro`** — the ambient `testIdProps` declaration, so the stamp needs no import:
  `{ "types": ["@playwright-elements/testids/macro"] }`.
- **`/esbuild`** — an adapter over the same transform, typed structurally, so esbuild is not a
  dependency. The Vite adapter and this one share `analyze`/`transform`/`core`; neither pulls a
  framework module (checked by `check-subpath-purity`).
- **`RAW_ATTRIBUTE` for hand-written DOM writes** — `setAttribute('data-testid', …)`,
  `element.dataset.testid = …` and markup strings that spell the attribute now fail the build
  with `file:line:col`, instead of surviving until the artifact scan.

### 🔧 Changed

- **No `vite` peer dependency.** Vite and esbuild are adapters, not requirements.
- **The CLI reads two declaration forms**: `{...testIdProps('p')}` in JSX and
  `stampId('p'[, key])` in code, judged against one project-wide path table.
- **The generated module's header has one source** (`cli/header.ts`), so the analyzer recognises
  the file the CLI writes instead of a copy that had drifted.

---

## [1.20.0] - 2026-11-10

### 🔧 Tooling & Dependencies

- **TypeScript 7 (native compiler)**: Type-checking migrated to the native TypeScript 7 compiler via `@typescript/native` (`tsgo`), replacing the legacy `typescript@^6` package.
- **Bun support**: Added `@types/bun` and included Bun types in `tsconfig` (`"types": ["node", "bun"]`) alongside a new `bun.lock` for Bun-based workflows.
- **Playwright peer bump**: `@playwright/test` and `playwright-core` peer dependencies raised from `>=1.62.x` to `>=1.65.x` (dev dependency `@playwright/test` bumped to `^1.65.0`).
- **`@types/node`** bumped to `^26.6.6`.
- **Node.js engine requirement** raised from `>=18.0.0` to `>=22.0.0` in both `playwright-elements` and `@playwright-elements/testids` (Node 18/20 are EOL; CI already tests 22/24/26).

---

## [1.19.0] - 2026-09-14

### 🚀 Major Changes



- **Type-Safe TestIds Module**: New `testIds` module with branded types for test ID generation, preventing ID misuse through the type system. Available via zero-dependency import `playwright-elements/testids`, or as a standalone package `@playwright-elements/testids` for true install-time isolation.

- **Custom Matcher Support**: Custom matchers added via `expect.extend()` now work seamlessly with WebElement instances and provide full TypeScript autocomplete.

### 🔧 Breaking Changes

- **TestId brand migration**: The `TestId` type migrated from `unique symbol` brand to a structural string brand (`__testIdBrand: "pe/testids"`). Two installed copies of the package now produce interoperable types. The `Kind` parameter is now covariant (not invariant): `TestId<'button'>` is assignable to `TestId<string>` but not vice versa. Plain strings are still rejected.

- **Custom Matcher Integration**: `expect()` and `softExpect()` now directly use @playwright/test's expect, so custom matchers added via `expect.extend()` work automatically with full TypeScript autocomplete.

### ✨ New Features


- **`testIds` module**: Type-safe test ID generation with `sid()`, `factory()`, `bareFactory()`, `ns()`, `testIdProps()`, `testIdValue()`, `unsafeId()`, and `assertNoPrefixCollisions()`.
- **`$byTestId` and related selectors**: Type-safe selectors that work with the new TestId types. Now accepts `string` (A7) for foreign registries.
- **Production stripping**: `testIdProps()` and `testIdValue()` honour a build-time-foldable flag (`TEST_IDS_ENABLED` / `PE_TESTIDS` / `NODE_ENV`). IDs are stripped from production builds automatically.
- **`createStrippableAttribute`**: Universal primitive for any strippable identity attribute (data-testid, data-qa, data-section-part). One mechanism covers 100% of identity attributes.
- **`createTestIds({ attribute })`**: Configurable factory for custom attribute names without global mutable state.
- **Zero-dep string selectors**: `testIdSelector`, `testIdPrefixSelector`, `testIdContainsSelector`, `testIdEndsWithSelector` exported from `@playwright-elements/testids` — usable in vitest/jsdom without Playwright.
- **`$byTestId` as one-line wrapper**: `$byTestId(id) === $(testIdSelector(id))` — single source of truth for selector shape.
- **Optional peer dependencies**: `@playwright/test` and `playwright-core` marked as optional peers — consumers using only `testIdProps` don't pull browser automation.

### 🐛 Bug Fixes

- Fixed type regression where `element.expect()` and `element.softExpect()` returned `any` instead of Playwright's full matcher types (regression from 1.18.2).
- Fixed `$byTestId` and `testIdProps` to accept typed `TestId<K>` parameters (previously only accepted `TestId<string>`).
- Fixed `assertNoPrefixCollisions` to use the same delimiter logic as `$byTestIdPrefix` (previously caused false positives for `idx-consent`/`idx-consents` pair).
- Fixed `.with()` to throw on non-WebElement/Function values (previously silently dropped them).
- Fixed `initBrowserInstance` to use Playwright's public `isMobile` fixture instead of private `_options` field (prevents silent degradation).

### 📦 Packaging

- Moved `chokidar` and `yargs` to `optionalDependencies` (only needed for CLI commands).
- Added `engines` field specifying Node.js >= 18.0.0.
- Added `sideEffects: true` to explicitly declare module has side effects.
- Added zero-dependency entry point at `playwright-elements/testids` for use in production code.
- Added exports for `./testIds/builder` and `./testIds/selectors` subpaths.
- Extracted test IDs builder into standalone package `@playwright-elements/testids` (zero runtime dependencies) for true install-time isolation. Framework `testIds/builder` now re-exports from this package.

**Note on peerDependencies:** Both `@playwright/test` and `playwright-core` are listed as peer dependencies. This is intentional because the library imports types directly from `playwright-core` (e.g., `Locator`, `Page`). While `@playwright/test` depends on `playwright` which depends on `playwright-core`, having both as peer dependencies with matching version ranges (`>= 1.62.x`) ensures type compatibility.

### 📝 Documentation Updates

- Updated README examples to fix missing `avatar` field in Component-Driven Testing example.
- Fixed README fixture examples to properly use `TestFixtures` generic parameter in `baseTest.extend()`.
- Added documentation about object destructuring pattern requirement for Playwright fixture parameters.
- Added comprehensive migration guide for 1.18.x → 1.19.0.

---



## [1.18.2] - 2024-XX-XX

### Previous Version

For changes in 1.18.2 and earlier, see the Git history.

---

[1.20.0]: https://github.com/DanteUkraine/playwright-elements/compare/1.19.0...1.20.0
[1.19.0]: https://github.com/DanteUkraine/playwright-elements/compare/1.18.2...1.19.0
[1.18.2]: https://github.com/DanteUkraine/playwright-elements/tree/1.18.2
