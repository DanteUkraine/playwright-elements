# Move a 1.x project to 2.0

2.0 is a smaller package, not a renamed one: the builder API, the declarative API and the selector
helpers are deleted, and the three lanes below cover what they did. The migration is mechanical,
and the CLI names the 1.x declaration it finds (`LEGACY_DECLARATION`) with the form it must become.

## Step 1 - pick the lane

| Your app | Lane | What you write |
|---|---|---|
| JSX (React) | macro mode | `{...testIdProps('p'[, key])}` |
| template (Vue, Angular) | runtime mode | `testIds.value(stampId('p'[, key]))` |
| no framework | runtime mode | `testIds.props(stampId('p'[, key]))` |

One lane per project. The lane is your build config, not an environment variable.

## Step 2 - replace the declarations

| 1.x | 2.0 |
|---|---|
| `defineTestId({ path: 'board.header' })` | the stamp at the element: `{...testIdProps('board.header')}` |
| `defineTestIdScope({ name, parent, target })` | a path segment: `welcome.weather` |
| `sid('board.header')` | `stampId('board.header')` |
| `factory('row', k => ...)` / `bareFactory` | `stampId('watchlist.row', rowId)` |
| `ns('board')` | the dot in the path |
| `unsafeId(...)` | `stampId(...)` - and fix the path it was escaping |

Before:

```ts
const boardHeader = defineTestId({ path: 'board.header' })
```

After:

```tsx
<header {...testIdProps('board.header')}>Board</header>
```

## Step 3 - replace the helpers

| 1.x | 2.0 |
|---|---|
| `testIdValue(id)` | `testIds.value(id)` |
| `createStrippableAttribute(...)` | `omitTestIdAttribute(props)` |
| `createTestIds(...)` | the generated module: `ids`, `selectors` |
| `quote(x)` | not needed; paths are literals |
| `testIdSelector(id)` | `stampSelector(id)` |
| `testIdExactSelector(id, key)` | `stampExactSelector(id, key)` |
| `testIdPrefixSelector`, `testIdContainsSelector`, `testIdEndsWithSelector` | `stampFamilySelector(id)` |

`omitTestIdAttribute(props)` keeps its signature and its behaviour: props unchanged in dev/E2E, a
copy without the test-ID attribute (case-insensitive) in production, every other prop intact.

## Step 4 - simplify the plugin call

```ts
// 1.x
testIdsPlugin({ macro: true, strip: 'strict' })

// 2.0
testIdsPlugin()
```

`strip: 'strict'`, `{ macro: true }`, `--macro` and `--no-selectors` are gone: macro mode is the
only plugin mode, and it strips. `registry` remains the only option.

## Step 5 - fix the imports

| 1.x import | 2.0 |
|---|---|
| `from '@playwright-elements/testids'` (works) | unchanged |
| `from '.../builder'`, `.../registry`, `.../selectors` | deleted; import from `/stamp`, `/strippable` or `@playwright-elements/testids` |
| `import { testIdProps } from '@playwright-elements/testids'` | delete the import; add `"types": ["@playwright-elements/testids/macro"]` to `tsconfig.json` |
| `from '.../vite'` or `.../esbuild` | `testIdsPlugin` from the same subpath |

## Step 6 - regenerate the module

Hand-written registries are gone. Delete the file the 1.x CLI wrote and let 2.0 write its own:

```bash
npx generate-registry generate   # src/testIds/registry.generated.ts
npx generate-registry check      # exit 0 or 1
```

The `migrate` and `discover` verbs no longer exist - the diagnostics of `generate` are the
migration report now. Commit the generated module; `check` is the CI gate that keeps it in step.

## Step 7 - verify the strip

```bash
npx tsc --noEmit                  # signatures only - this proves nothing about the strip
npx vite build
grep -r "data-testid\|pe1\." dist/ ; echo "exit=$?"     # expect: no match, exit 1
PE_TESTIDS=on npx vite build
grep -rc "pe1\." dist/assets/*.js                       # expect: at least one match
```

Playwright still finds the element in both lanes, and the production DOM shows no attribute:

```html
<header>Board</header>
```

## What does not change

- `PE_TESTIDS=on|off` and its precedence over `NODE_ENV`.
- The `data-testid` attribute and the `pe1.` value format, including `pe1.<path>@<len>:<key>`.
- `omitTestIdAttribute(props)`.
- `parseStampValue(id)` reads both keyed and unkeyed values.
