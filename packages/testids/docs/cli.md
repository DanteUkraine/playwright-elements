# Run the generator

The CLI is `generate-registry`. It reads every declaration in the project - the JSX stamp and the
`stampId(...)` call - validates the paths, and writes one typed module your tests import. It is
the only thing that writes that module.

```bash
npx generate-registry generate   # write src/testIds/registry.generated.ts
npx generate-registry check      # CI gate: exit 1 when the file is missing or stale
```

`generate` is the default, so `npx generate-registry` does the same thing.

## Flags

| Flag | Meaning |
|---|---|
| `--project <tsconfig>` | the TS project to scan (default: the nearest `tsconfig.json`, else a `src/` scan) |
| `--out <file>` | the module to write (default: `src/testIds/registry.generated.ts`) |
| `--format <text\|json>` | diagnostic format (default: `text`) |
| `--forward <module#export>` | a component that passes a stamp on to its element (repeatable); give the build plugin the same entries |
| `--version`, `-v` | print the version and exit 0 |
| `--help`, `-h` | print the usage and exit 0 |

Flags may come before the verb: `generate-registry --project tsconfig.app.json` runs `generate`.

The test-ID attribute is `data-testid` and is not configurable: the build adapters and
`stampProps` write it, so a registry that claimed another name would describe a DOM the stamps
never produce. `--attribute` was removed in 2.0: it is an unknown option and exits 2 (`ARGUMENTS`).

## Exit codes

| Code | Meaning |
|---|---|
| `0` | success |
| `1` | `check` only: the module is missing or out of date |
| `2` | invalid arguments, invalid declarations, or an incomplete migration |
| `3` | I/O or lock error |

Diagnostics go to **stderr**, as one line each:

```text
src/components/Board.tsx:12:5 [DUPLICATE_PATH] board.header is declared in src/components/Header.tsx:9:5 too
```

With `--format json` the same diagnostics are one JSON array on stderr, with the same relative
coordinates. An argument error is one of them: an unknown command or option, or a malformed
`--forward` entry, is `ARGUMENTS` in that array, and the usage that follows it in text is left out.
Data - the version, the help text - goes to stdout.

## What it refuses

| Code | When |
|---|---|
| `ARGUMENTS` | `--format` is neither `text` nor `json`, or a `--forward` entry is not `<module>#<export>` |
| `UNRESOLVED_FORWARD` | a `--forward` entry names a module or an export the project cannot resolve |
| `NO_SOURCES` | the project has no TypeScript sources to scan |
| `SYNTAX` | a scanned file does not parse |
| `TSCONFIG` | the tsconfig could not be read |
| `UNRESOLVED_STAMP_IMPORT` | a `stampId` call the generator cannot prove is the package's, so its path would be missing from the registry |
| `TYPESCRIPT_MISSING` | `typescript` is not installed where the CLI can load it |
| `DUPLICATE_PATH`, `DUPLICATE_VALUE`, `DUPLICATE_KIND`, `LEAF_AND_GROUP` | two declarations describe the same ID, or one path is both a leaf and a branch |
| `LEGACY_DECLARATION`, `DECLARATION_*` | a 1.x declaration is still in the tree; the diagnostic teaches the stamp it must become |
| `RAW_ATTRIBUTE` | a hand-written `data-testid`, `dataset.testid` or markup string |
| `MACRO_*` | a stamp the analysis cannot prove (see the package README) |
| `OUT_OF_DATE` | `check` found drift |
| `UNOWNED_OUTPUT`, `UNSAFE_OUTPUT`, `PATH_OUTSIDE_ROOT`, `OUTPUT_LOCKED` | the writer refused: the output would overwrite an input, is outside the project, or is locked by a concurrent run |
| `IO` | a read or write failed |

## Only the CLI writes

`check` is read-only. It exits 1 on drift and never touches the file.

`generate` computes the module in memory and compares inodes before writing: if the output path is
one of the scanned sources or a tsconfig, it refuses instead of destroying the input. Nothing else
in the package writes to your tree - adapters verify and fail, they never fix.

## Use it in CI

```json
{
  "scripts": {
    "testids": "generate-registry",
    "testids:check": "generate-registry check"
  }
}
```

```bash
npm run testids && npm run testids:check
```

The first run writes or refreshes the module; the second proves the committed file matches the
source. A pull request that changes a declaration without regenerating fails on exit 1.

## Check it worked

```bash
npx generate-registry check; echo "exit=$?"      # expect exit=0 on a fresh tree
printf '\n<div {...testIdProps("board.grid")} />\n' >> src/components/Board.tsx
npx generate-registry check; echo "exit=$?"      # expect exit=1 and OUT_OF_DATE
npx generate-registry generate
grep -n "board" src/testIds/registry.generated.ts # the new entry is there
```
