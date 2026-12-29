---
layout: default
title: Test IDs Module
---
[Go to Main Page >>](./../README.md)

# Test IDs Module

**Test IDs that exist once, ship never.**

You write an ID where the element is, one command turns every declaration into a typed module
your tests import, and the production build takes the ID — and its value — back out.

```
your JSX      ──► testIdProps('board.grid') ──► generate-registry ──► ids / selectors ──► your tests
your template ──► stampId('board.grid') ─────────────────────────────► testIds.value(…) ──► the page
```

This page is the site version of the package contract. The authoritative text — every diagnostic
code, the environment matrix, the generated module — is
[`packages/testids/README.md`](https://github.com/DanteUkraine/playwright-elements/blob/main/packages/testids/README.md).

## Before you start

- Node ≥ 22, TypeScript ≥ 5.4.
- A frontend app that already builds (Vite/Rollup, esbuild, Next.js, webpack, Rspack/Rsbuild, Nuxt or Angular).
- `npm install -D @playwright-elements/testids`.

You do not need to change how you write tests, and you do not need a registry file by hand.

## Two modes — pick one per project

The two forms are two *modes*, and they are not interchangeable in one project.

| | **Macro mode** (JSX) | **Runtime mode** (templates, no plugin) |
|---|---|---|
| Who rewrites the code | the build plugin | nobody |
| You write | `{...testIdProps('p')}` | `testIds.value(stampId('p'))` |
| Attribute in production | removed **before** JSX lowering | becomes `undefined`; the host omits the attribute |
| What ships in production | **nothing** — no value, no path, no codec | the value builder and the `pe1.` codec |
| `data-testid={...}` in JSX | build error (`RAW_ATTRIBUTE`) | allowed |
| Duplicate/key checks | build time, with `file:line:col` | runtime throw |

Mode is decided by your toolchain — **not** by an environment variable: it is your build config
(the plugin is in `plugins`, or it is not). Whether the attribute appears at all is a separate
question, answered by `PE_TESTIDS`.

## Lane A — JSX (macro mode)

### 1. Enable it — two files

```ts
// vite.config.ts
import { testIdsPlugin } from '@playwright-elements/testids/vite'

export default defineConfig({ plugins: [testIdsPlugin(), react()] })
```

```json
// tsconfig.json
{ "compilerOptions": { "types": ["@playwright-elements/testids/macro"] } }
```

Nothing else to configure. `testIdProps` needs no import — it is a reserved macro.

**Next.js** takes no plugin: wrap the config, and `next build` (Turbopack or webpack) and
`next dev` all run the transform. The `tsconfig` line is the same.

```js
// next.config.mjs
import { withTestIds } from '@playwright-elements/testids/next'

export default withTestIds({ /* your config */ }, { forward: ['next/link#default'] })
```

**webpack**, **Rsbuild**, **Nuxt** and **Angular** wire the same transform through their own
hooks, and the `tsconfig` line stays the same:

- **webpack** — `TestIdsWebpackPlugin` analyses the project at build start and appends its
  `module.rules` entries, or add `@playwright-elements/testids/webpack/loader` to them yourself.
- **Rsbuild** — `pluginTestIds()` registers the flag swap and the module transform, and runs the
  analysis `onBeforeBuild`.
- **Nuxt** — add the module to `modules`; a Vite build appends the Vite plugin, a webpack build
  appends the loader rules.
- **Angular** — the esbuild plugin re-exported for `@angular-builders/custom-esbuild`.

Each setup, with the exact config, is in the
[package README](https://github.com/DanteUkraine/playwright-elements/blob/main/packages/testids/README.md).

### 2. Your first ID

```tsx
export function BoardHeader() {
  return <header {...testIdProps('board.header')}>Board</header>
}
```

**Check it worked:** run `npm run dev`, open DevTools and look at the element —

```html
<header data-testid="pe1.board.header">Board</header>
```

### 3. IDs that repeat

```tsx
export function WatchlistRow({ rowId, symbol }: { rowId: string; symbol: string }) {
  return <li {...testIdProps('watchlist.row', rowId)}>{symbol}</li>
}
```

```html
<li data-testid="pe1.watchlist.row@4:AAPL">AAPL</li>
```

`rowId` must be a parameter or a `const` that already holds a `string`. A property read
(`row.symbol`) or a number is a build error — compute it first with `String(row.symbol)`.

### 4. When your component forwards props

```tsx
function Panel({ title, ...rest }: { title: string } & ComponentProps<'section'>) {
  return <section {...rest}>{title}</section>   // build error: UNSAFE_SPREAD
}
```

The build refuses it because `rest` can carry `data-testid` under a key no static analysis can
see. The fix is one import and one call:

```tsx
import { omitTestIdAttribute } from '@playwright-elements/testids/strippable'

function Panel({ title, ...rest }: { title: string } & ComponentProps<'section'>) {
  return <section {...omitTestIdAttribute(rest)} {...testIdProps('panel.root')}>{title}</section>
}
```

`omitTestIdAttribute` returns the props unchanged in dev/E2E and a copy without the test-ID
attribute in production, compared case-insensitively. It must be an import: the compiler proves
"this is the package's helper" from the import, so your own `omitTestIdAttribute` from
`./utils` is not mistaken for it. The stamp goes **last**, so a caller's spread cannot overwrite
it in the E2E lane (`MACRO_NOT_LAST` otherwise).

A component that passes its props on to the one element it renders - a link, an icon button - can
take the stamp at the call site once the project names it in `forward`, with the same entries in
the plugin and in `generate-registry --forward`:

```tsx
// testIdsPlugin({ forward: ['./src/ui/NavLink#NavLink'] })
<NavLink href="/" {...testIdProps('nav.home')} />
```

An entry is `<module>#<export>`, resolved as an import at the project root, and the component is
matched by symbol, through imports and `const` copies, and by type identity (a wrapper, or a binding typed otherwise, is not). An entry the project cannot resolve is `UNRESOLVED_FORWARD`. Its props land on
that element, so in a module a tsconfig includes every other spread on it is judged as one on a DOM element: an opaque spread is
`UNSAFE_SPREAD` until it goes through `omitTestIdAttribute`, stamped or not. A module no tsconfig includes resolves no tag, so
there, while `forward` names a component, an opaque spread on any component the module does not declare and name only as a JSX tag or in a type is `UNSAFE_SPREAD`, helper or not.

### 5. Generate the test module

```bash
npx generate-registry generate   # scans TS/TSX, writes src/testIds/registry.generated.ts
npx generate-registry check      # CI gate: exit 1 if the file is missing or stale
```

```ts
import { ids, selectors } from '../testIds/registry.generated'

await page.locator(selectors.board.header).click()
const header: TestId<'board.header'> = ids.board.header
```

## Lane B — templates (runtime mode)

No plugin means no macro, so you build the value yourself and let the host decide.

```ts
import { stampId } from '@playwright-elements/testids/stamp'
import { testIds } from '@playwright-elements/testids/strippable'
```

```vue
<li :data-testid="testIds.value(stampId('watchlist.row', row.symbol))">{{ row.symbol }}</li>
```

```html
<!-- Angular -->
<li [attr.data-testid]="testIds.value(stampId('watchlist.row', row.symbol))">{{ row.symbol }}</li>
```

`testIds.value(id)` returns the string while test IDs are on and `undefined` when they are off —
every template system renders `undefined` as "no attribute". The strip is a value, not a build
step.

## Lane C — no framework

Spread the object; never write the attribute name.

```ts
const el = document.createElement('li')
for (const [name, value] of Object.entries(testIds.props(stampId('watchlist.row', symbol)))) {
  el.setAttribute(name, value)
}
```

`testIds.props` gives `{ 'data-testid': … }`, or a frozen `{}` when stripped. With an adapter the
lane reaches the bundle as a module constant: the plugin resolves the package's `lib/flag.js` to
`flag.strip.js` or `flag.keep.js`, so a library build behaves like an app build. With no adapter it
is an ordinary environment read that a bundler can fold - `lib/flag.js` names
`process.env.PE_TESTIDS` and `process.env.NODE_ENV` literally, so a `define` for either one decides
the lane.

## Environment variables

| Value | Effect |
|---|---|
| `PE_TESTIDS=on` | emit, even in a production build (the E2E lane) |
| `PE_TESTIDS=off` | strip, even in a dev build |
| unset | `vite dev` emits, `vite build` strips (macro mode) / `NODE_ENV` decides (runtime mode) |

Measured on a one-component fixture, macro mode, `vite build`:

| `PE_TESTIDS` | `--mode` | `pe1.` in the bundle | Meaning |
|---|---|---|---|
| unset | `production` | 0 | stripped |
| unset | `development` | 0 | a **build** always strips, whatever the mode |
| `on` | `production` | 1 | E2E lane: the override wins |
| `off` | `development` | 0 | unchanged, already stripped |

In `vite dev` the stamp is rewritten to `stampProps(...)` before it reaches the browser, so dev
always emits — no variable involved.

## What ships, per mode

| Mode | Lane | `data-testid` in the DOM | Bundle |
|---|---|---|---|
| Macro | `vite dev` | present | value + codec |
| Macro | `PE_TESTIDS=on vite build` | present | value + codec |
| Macro | `vite build` | absent | **nothing** |
| Runtime | `vite build` | absent | value builder + `pe1.` codec |

## The generated module

```ts
export const testIdAttribute = 'data-testid'

export const ids = {
  board: { header: stampId('board.header') },
  watchlist: { row: (key: string) => stampId('watchlist.row', key) },
}

export const selectors = {
  board: { header: stampSelector('board.header') },
  watchlist: {
    row: {
      exact: (key: string) => stampExactSelector('watchlist.row', key),
      family: () => stampFamilySelector('watchlist.row'),
    },
  },
}
```

To read a value back: `parseStampValue(id)` → `{ path, key? }`.

## Rules

**Path** — dot-separated lowercase ASCII (`board.grid`). Empty segments, `__proto__` /
`constructor` / `prototype`, leaf-vs-branch conflicts and duplicate declarations are errors. File
name, line and render order never affect the ID.

**Key** — second argument, always a `string`-typed local binding. A runtime `undefined` never
turns into the static value: it throws. U+0000 throws too (it has no CSS spelling).

**One site per path**, in whichever form you use.

## Diagnostic codes

| Code | Meaning |
|---|---|
| `MACRO_NON_DOM`, `MACRO_NOT_LAST`, `MACRO_ALIAS`, `MACRO_SHADOWED`, `MACRO_MULTIPLE`, `MACRO_CALL_POSITION` | the stamp is in an unsupported position |
| `UNRESOLVED_FORWARD` | a `forward` entry names a module or an export the project cannot resolve |
| `MACRO_PATH_NOT_LITERAL`, `MACRO_INVALID_PATH`, `MACRO_NO_ARGUMENTS`, `MACRO_TOO_MANY_ARGUMENTS` | the path is not a well-formed literal |
| `MACRO_KEY_FORM`, `MACRO_KEY_TYPE`, `MACRO_KEY_BINDING` | the key is not a string-typed binding live at the stamp |
| `MACRO_RUNTIME_IMPORT`, `MACRO_REGISTRY_IMPORT` | app code pulled the package runtime or the registry into a bundle |
| `RAW_ATTRIBUTE`, `UNSAFE_SPREAD` | a hand-written attribute (JSX, `setAttribute`, `dataset`, a markup string), or an unwrapped opaque spread |
| `SIDE_EFFECT`, `TESTID_IN_BUSINESS_CODE` | an argument with side effects, or an ID read as application state |
| `RETAINED_ATTRIBUTE`, `RETAINED_TEST_ID`, `UNANALYZED_MODULE` | a production artifact still carries the attribute, a value, or a module the scan could not read |
| `DUPLICATE_PATH`, `DUPLICATE_VALUE`, `DUPLICATE_KIND` | the registry cannot be generated unambiguously |
| `LEGACY_DECLARATION` | a 1.x declaration is still in the tree |

## Guarantees

Macro mode fails the build — it does not warn — when:

1. a declaration is malformed, or one path has two declaration sites;
2. a raw, computed or hand-written attribute can reach a DOM element;
3. an opaque spread on a plain lowercase tag (`<div>`, not `<motion.div>`), on a tag typed as tag
   names that carries a stamp, or, in a module a tsconfig includes, on a component named in
   `forward` (recognized by symbol or by type identity: one held under another type, such as
   `memo(Link)` or a `let` typed `any`, is judged as any component), is not wrapped in
   `omitTestIdAttribute`, or, while `forward` names a component, sits
   on a component that a module no tsconfig includes does not declare and name only as a JSX tag or in a type,
   where no tag resolves;
4. an emitted chunk, the HTML entry, `public/` markup or a source map still carries the attribute
   name or a test-ID value.

`tsc --noEmit` proves none of this — it only checks signatures. Build for real.

## What survives

| Entry | Exports |
|---|---|
| `/stamp` | `stampId`, `stampProps`, `stampSelector`, `stampExactSelector`, `stampFamilySelector`, `parseStampValue`, `encodeStampValue`, `validateStampPath`, `validateStampKey`, `isStampPath`, `findDuplicateStamps`, `findDuplicateStampValues`, `assertNoDuplicateStamps`, `STAMP_VALUE_PREFIX`, `STAMP_KEY_SEPARATOR`, `STAMP_RESERVED_SEGMENTS`, `TEST_ID_MACRO_NAME`, types `TestId` / `StampKeyArgument` / `ParsedStamp` |
| `/strippable` | `omitTestIdAttribute`, `testIds`, `TEST_IDS_ENABLED` |
| `/macro` | the ambient `testIdProps` (types only) |
| `/vite`, `/esbuild`, `/angular` | `testIdsPlugin` |
| `/next` | `withTestIds` |
| `/webpack` | `TestIdsWebpackPlugin`; `/webpack/loader` — the loader for manual `module.rules` wiring |
| `/rsbuild` | `pluginTestIds` |
| `/nuxt` | the Nuxt module (default export) |
| CLI | `generate-registry generate \| check` |
| generated | `ids`, `selectors`, `testIdAttribute` |

## Migrating from 1.x

Deleted, not renamed — the survivors already cover it.

| 1.x | 2.0 |
|---|---|
| `import { testIdProps } from '@playwright-elements/testids'` | delete — it is a macro |
| `sid`, `factory`, `bareFactory`, `ns`, `unsafeId`, `defineTestId*` | `stampId` |
| `testIdValue(id)` | `testIds.value(id)` |
| `createStrippableAttribute`, `createTestIds`, `quote` | `testIds` |
| `testId*Selector` | `stampSelector` / `stampExactSelector` / `stampFamilySelector` |
| `omitTestIdAttribute(props)` | **unchanged** |
| `testIdsPlugin({ macro: true, strip: 'strict' })` | `testIdsPlugin()` |
| `/builder`, `/registry`, `/selectors` | removed |
| `PE_TESTIDS`, `pe1.` values | **unchanged** |

## See also

- [Best practices](./best_practices.md)
- [Migration guide](./migration_guide.md)
- [FAQ](./faq.md)
