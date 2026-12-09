# AGENTS.md — working in this repository autonomously

This file is for AI coding agents (Copilot, Claude, Vibe, etc.). Follow it
instead of asking a human for repo conventions.

## What this repo is

`playwright-elements` (root package, workspace root) — a Playwright extension
library. The workspace `packages/testids` is the standalone,
zero-dependency `@playwright-elements/testids` package (test ID building,
emission, stripping, registry generation, strict Vite adapter). The root
package re-exports it.

## Package manager & runtimes

- npm workspaces (`packages/*`). Bun 1.4.4 is also supported (CI runs both).
- Node >= 22 (engines). CI matrix: Node 22/24/26 on ubuntu/macos/windows.
- Never publish to npm, push, or open a PR unless the user explicitly asks.

## Canonical commands

```bash
npm ci                      # install (or: bun install)
npm run build               # builds packages/testids then the root package
npm run lint                # eslint over src (pre-commit hook runs it too)
npm run lint:tests          # eslint over test suites (playwright ruleset)
npm run ci:check-all        # entry points, subpath purity, readme fences, docs coverage
npm run ci:check-coverage   # package suite under V8 coverage + per-group ratchets
npm run test:types          # tsc type tests
npm run test:unit           # root unit suite (playwright runner)
npm run test:unit --workspace @playwright-elements/testids   # testids package suite
npm run integration:test    # needs `npm run integration:server` running on :3457
```

## Layout

- `src/` — root package source (Playwright-bound API). `src/testIds/` re-exports
  `@playwright-elements/testids` and adds `$byTestId*` selectors.
- `packages/testids/` — the standalone package. `src/` browser-safe modules
  (`builder`, `strippable`, `selectors`, `registry`), `src/cli/` node-only
  `generate-registry` bin, `src/vite/` node-only strict Vite plugin.
- `packages/testids/test/` — package tests (playwright runner). Fixtures are
  self-contained (tmp dirs); tests must not depend on any external project.
- `test/`, `integration.tests/` — root suites. `test/ci/` — CI guard scripts.
- `docs/` — GitHub Pages site (Jekyll). Root `README.md` is also the npm page
  (its `docs/*.md` links are rewritten at publish time by `prepare-readme.ts`).

## Documentation rules

- Public API changes must be documented in `packages/testids/README.md`,
  `docs/test_ids.md`, and the agent guide `packages/testids/AGENTS.md`.
  `npm run ci:check-docs-coverage` fails CI if an export is undocumented.
- `npm run ci:check-readme-fences` validates code fences in README.md,
  packages/testids/README.md, docs/test_ids.md.
- `.github/workflows/docs.yml` runs these checks on PRs.

## Conventions

- TypeScript strict; CJS output (`"type": "commonjs"`); no top-level await in
  the CLI bin (shebang must survive `tsc`).
- Browser entry points of `@playwright-elements/testids` must stay
  zero-dependency: no Node API, no `typescript`/`vite` imports. Node-only code
  lives under `src/cli/` and `src/vite/` and is guarded by
  `test/ci/check-subpath-purity.sh`.
- Tests: Playwright test runner (`*.spec.ts`), no new test frameworks. Fixtures
  in tmp dirs. Avoid `toBeTruthy()`/`toBeFalsy()` (vacuous-assertion hook).
- Commits: small, per stage; pre-commit hook runs `npm run lint`, `npm run
  lint:tests` and the vacuous-assertion check.
- `test/eslint-suppressions.json` is a ratchet: it records the pre-existing
  violations in the legacy suites so the tests can be linted today. Counts may
  only go down — lower one when you fix a file, never raise one for new code.
- `test/ci/check-coverage.sh` delegates its report to
  `test/ci/check-coverage.mjs`, which merges the V8 dumps in batches. A single
  `c8 report` call over the whole dump directory (~1000 dumps: the suite spawns
  the CLI hundreds of times) silently loses executed ranges and reports a lower
  number for the same tree. A batch also never mixes a suite dump (the worker
  that ran the in-process specs) with a child dump (one spawned CLI or Vite
  build): their records for one file differ by size, and c8 drops the dense one
  — 97.07% against 94.17% for the same dumps. Never replace the chunked merge
  with one call, never batch the two classes together, and never lower a
  `coverage` min to clear a red gate.
- Nothing under `test/` is generated output. `generateIndexFile` runs only
  against temp directories (`test/index.generator.spec.playwright.ts`,
  `test/index.generator.cli.spec.playwright.ts`), and the types spec asserts its
  signature instead of calling it: the old `generateIndexFile('./test')` rewrote
  every barrel in the tree, so each root run left seven modified files and the
  bytes depended on which test wrote last. `npm run ci:check-tree-clean` fails if
  a run writes into the checkout again.

## Test IDs package (v1.1.0) — where the full agent guide lives

See `packages/testids/AGENTS.md` for the exhaustive, machine-readable guide:
`defineTestId` grammar, the `generate-registry` CLI contract (commands, flags,
exit codes, diagnostic catalog), the generated registry API, scopes, the strict
Vite plugin, `PE_TESTIDS` semantics, and CI integration snippets.
