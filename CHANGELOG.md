# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [1.21.0-rc1] - 2026-12-10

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

## [2.0.0-rc1] - 2026-12-10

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
