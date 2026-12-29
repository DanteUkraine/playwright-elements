# @playwright-elements/testids

**Test IDs that exist once, ship never.**

You write an ID where the element is, one command turns every declaration into a typed module
your tests import, and the production build takes the ID (and its value) back out.

```
your JSX      ──► testIdProps('board.grid') ──► generate-registry ──► ids / selectors ──► your tests
your template ──► stampId('board.grid') ─────────────────────────────► testIds.value(…) ──► the page
```

Two lanes, and only the first one has a registry: `generate-registry` reads `.ts`/`.tsx` sources, so
it sees a JSX stamp and cannot see a `stampId` call written inside a template. A template project
needs no registry - it carries the ids as values at runtime.

## Before you start

- Node ≥ 22, TypeScript ≥ 5.4.
- A frontend app that already builds (Vite/Rollup, esbuild, Next.js, webpack, Rspack/Rsbuild, Nuxt or Angular).
- `npm install -D @playwright-elements/testids`.

You do **not** need to change how you write tests, and you do not need a registry file by hand.

## Two modes — pick one per project

The two forms you will see below are not two styles of the same thing; they are two *modes*, and
they are not interchangeable in one project.

| | **Macro mode** (JSX) | **Runtime mode** (templates, no plugin) |
|---|---|---|
| Who rewrites the code | the build plugin | nobody |
| You write | `{...testIdProps('p')}` | `testIds.value(stampId('p'))` |
| Attribute in production | removed **before** JSX lowering | becomes `undefined`; the host omits the attribute |
| What ships in production | **nothing** — no value, no path, no codec | the value builder and the `pe1.` codec |
| `data-testid={...}` in JSX | ❌ `RAW_ATTRIBUTE` build error | allowed |
| Duplicate/key checks | build time, with `file:line:col` | runtime throw |

Mode is decided by your toolchain, not by taste — and **not** by an environment variable: it is
your build config (the plugin is in `plugins`, or it is not). Whether the attribute appears at all
is a separate question, answered by one variable, `PE_TESTIDS` — the full matrix is in
[Environment variables](#environment-variables--the-whole-matrix).

---

## Lane A — JSX (macro mode)

### Step 1. Enable it — two files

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

List `testIdsPlugin()` before any other plugin with `enforce: 'pre'`: a stamp in a module that
another plugin changed first is refused. **Vitest** runs the same plugin. A test file it serves
(`*.test.*`, `*.spec.*`) may write `data-testid` and spread props, as mocks do; a build that bundles
the file refuses both, and a stamp in it is refused in either case.

**Next.js** takes no plugin: wrap the config, and `next build` (Turbopack or webpack) and
`next dev` all run the transform. Keep `withTestIds` the outermost wrapper: it returns a config
function. The `tsconfig` line is the same.

```js
// next.config.mjs
import { withTestIds } from '@playwright-elements/testids/next'

export default withTestIds({ /* your config */ }, { forward: ['next/link#default'] })
```

**webpack** adds the plugin to `webpack.config.js`; it runs the project analysis at build start
and injects the loader into `module.rules`. The `tsconfig` line is the same.

```js
// webpack.config.js
const { TestIdsWebpackPlugin } = require('@playwright-elements/testids/webpack');

module.exports = {
  plugins: [new TestIdsWebpackPlugin({ forward: ['./src/ui/NavLink#NavLink'] })],
};
```

Or wire the loader manually, without the plugin (the loader runs its own analysis on first load):

```js
// webpack.config.js
module.exports = {
  module: {
    rules: [{
      test: /\.[cm]?[jt]sx?$/,
      exclude: /node_modules/,
      enforce: 'pre',
      use: ['@playwright-elements/testids/webpack/loader'],
    }],
  },
};
```

**Rsbuild** adds the plugin to `rsbuild.config.ts`. The `tsconfig` line is the same.

```ts
// rsbuild.config.ts
import { defineConfig } from '@rsbuild/core';
import { pluginTestIds } from '@playwright-elements/testids/rsbuild';

export default defineConfig({ plugins: [pluginTestIds()] });
```

**Nuxt** adds the module to `nuxt.config.ts`. For Vite builds (the Nuxt 3+ default) it appends
the Vite plugin; for webpack builds it appends the webpack loader rules. The `tsconfig` line is
the same.

```ts
// nuxt.config.ts
export default defineNuxtConfig({
  modules: ['@playwright-elements/testids/nuxt'],
  testIds: { forward: ['./app/components/NavLink.vue#default'] },
});
```

**Angular** (17+, esbuild-based builder) adds the plugin through
`@angular-builders/custom-esbuild`. The `tsconfig` line is the same. Angular's esbuild builder
hands a plugin no `command`, so `ng serve` needs `lane: 'keep'` in the development configuration
— or `PE_TESTIDS=on` for the E2E lane.

```json
// angular.json
{
  "builder": "@angular-builders/custom-esbuild:application",
  "options": {
    "plugins": ["@playwright-elements/testids/angular"]
  },
  "configurations": {
    "development": {
      "plugins": [["@playwright-elements/testids/angular", { "lane": "keep" }]]
    }
  }
}
```

### Step 2. Your first ID

```tsx
// src/components/BoardHeader.tsx
export function BoardHeader() {
  return <header {...testIdProps('board.header')}>Board</header>
}
```

**Check it worked:** run `npm run dev`, open DevTools and look at the element —

```html
<header data-testid="pe1.board.header">Board</header>
```

### Step 3. IDs that repeat

A list item needs one ID per instance. Pass a **string-typed local** as the second argument:

```tsx
export function WatchlistRow({ rowId, symbol }: { rowId: string; symbol: string }) {
  return <li {...testIdProps('watchlist.row', rowId)}>{symbol}</li>
}
```

```html
<li data-testid="pe1.watchlist.row@4:AAPL">AAPL</li>
```

`rowId` must be a parameter or a `const` that already holds a `string`. `row.symbol` (a property
read) or a number is a build error — compute it first:

```tsx
const rowId = String(row.symbol)   // ✅
```

### Step 4. When your component forwards props

This is the step that surprises everybody. Suppose the component passes unknown props to its
element:

```tsx
function Panel({ title, ...rest }: { title: string } & ComponentProps<'section'>) {
  return <section {...rest}>{title}</section>   // ❌ build error: UNSAFE_SPREAD
}
```

The build refuses it because `rest` can carry `data-testid` under a key no static analysis can
see — and shipping an attribute a *caller* injected is the leak this package exists to prevent.
The fix is one import and one call:

```tsx
import { omitTestIdAttribute } from '@playwright-elements/testids/strippable'

function Panel({ title, ...rest }: { title: string } & ComponentProps<'section'>) {
  return <section {...omitTestIdAttribute(rest)} {...testIdProps('panel.root')}>{title}</section>
}
```

**What `omitTestIdAttribute` does:** it returns the props unchanged in dev/E2E and a copy
**without the test-ID attribute** in production (compared case-insensitively, so `DATA-TESTID`
is caught too). Every other prop — handlers, `aria-*`, `className`, `ref` — survives, in both
modes.

**Why it must be an import:** the compiler proves "this is the package's helper" from the import.
A global name would make your own `omitTestIdAttribute` from `./utils` indistinguishable from it.

**Order matters:** the stamp goes **last**, so a caller's spread cannot overwrite it in the E2E
lane:

```tsx
<div {...omitTestIdAttribute(rest)} {...testIdProps('board.grid')}>   ✅
<div {...testIdProps('board.grid')} {...omitTestIdAttribute(rest)}>   ❌ MACRO_NOT_LAST
```

You only need this in components that forward props. A component that renders its own element
with known props never imports it — four files in the reference app have stamps and no helper.

**A stamp on the component itself.** A link or a button that passes its props on to the one element
it renders can take the stamp at the call site, once the project names it in `forward` — in the
plugin and in the generator, with the same entries:

```ts
testIdsPlugin({ forward: ['./src/ui/NavLink#NavLink'] })
```

```bash
npx generate-registry generate --forward ./src/ui/NavLink#NavLink
```

```tsx
<NavLink href="/" {...testIdProps('nav.home')} />   ✅ the ID lands on the <a> NavLink renders
```

An entry is `<module>#<export>` (`next/link#default` for a default export), resolved the way an
import at the project root is. The build matches the component by symbol, through imports and
`const` copies, and by type identity, so another `NavLink` of an unrelated type is still a component; the component has to pass the
attribute on, as `Panel` does above.
Because its props land on that element, every other spread on it is judged as a spread on a DOM
element, stamp or no stamp: `<NavLink {...rest} />` is `UNSAFE_SPREAD` until `rest` goes through
`omitTestIdAttribute`. A module no tsconfig includes resolves no tag, so while `forward` names a
component, an opaque spread on any component that module does not declare and name only as a
JSX tag or in a type (a rule on names: a value handed on without its name is not seen) is `UNSAFE_SPREAD`, helper or not: add the module to a tsconfig and wrap the spread in
`omitTestIdAttribute`, which a component named in `forward` still needs there, or enumerate the
props it passes.

### Step 5. Generate the test module

```bash
npx generate-registry generate   # scans TS/TSX, writes src/testIds/registry.generated.ts
npx generate-registry check      # CI gate: exit 1 if the file is missing or stale
```

```ts
// tests/board.spec.ts
import { ids, selectors } from '../testIds/registry.generated'

await page.locator(selectors.board.header).click()
const header: TestId<'board.header'> = ids.board.header
```

---

## Lane B — templates (runtime mode)

No plugin means no macro, so you build the value yourself and let the host decide.

```ts
// WatchlistRow.vue — <script setup lang="ts">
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

`testIds.value(id)` returns the string while test IDs are on, and `undefined` when they are off —
every one of these template systems renders `undefined` as "no attribute". The lane behind it is a
constant your bundler folds, so it is still decided at build time:

| Build | `data-testid` in the page |
|---|---|
| `vite build` (or any bundler that folds `process.env.NODE_ENV="production"`) | absent |
| a dev server (`NODE_ENV="development"`) | present |
| a production build with `define: { 'process.env.PE_TESTIDS': '"on"' }` | present - the E2E lane |
| a bundle that carried no `define` at all | absent |
| Node: tests, SSR, the CLI | present, unless `NODE_ENV=production` |

The last-but-one row is the safe default and it is deliberate: an artifact that cannot say whether
it is production must not carry the attribute. If your bundler defines neither variable, define
`process.env.PE_TESTIDS` yourself for the lane you want.

The values are read as literal `process.env.X` expressions in one place
(`packages/testids/src/flag.ts`). That spelling is what makes the table true - an alias like
`const env = process.env` defeats every `define`, which is exactly how an earlier build shipped
the attribute.

This lane needs no registry, and that is not an oversight: the generator is a macro-mode tool. It
reads `.ts`/`.tsx`, so a `stampId` call inside a `.vue` or `.svelte` template is invisible to it -
`generate` writes an empty module - and in JSX it refuses the two forms this lane uses:

| In JSX, in this lane | What the generator says |
|---|---|
| `data-testid={testIds.value(…)}` | `RAW_ATTRIBUTE` - an explicit attribute in JSX is macro mode's to refuse |
| `{...testIds.props(…)}` | `UNSAFE_SPREAD` - macro mode cannot read the keys of a non-literal spread |
| `stampId(path)` inside a helper such as `tid` | `MACRO_PATH_NOT_LITERAL` - the path has to be a literal at the call site |

The `tid` helper below is therefore a test-lane helper, not a generator-friendly one. A project that mixes
macro JSX with runtime templates has to keep the runtime part out of the project the generator
reads, or drive the ids by pattern (`getByTestId(/^pe1\./)`) and skip `check`.

Shorten it once per project if you like:

```ts
// src/test-ids.ts
export const tid = (path: string, key?: string) =>
  testIds.value(stampId(path, ...(key === undefined ? [] : [key])))
```

## Lane C — no framework

Spread the object; never write the attribute name.

```ts
import { stampId } from '@playwright-elements/testids/stamp'
import { testIds } from '@playwright-elements/testids/strippable'

const el = document.createElement('li')
for (const [name, value] of Object.entries(testIds.props(stampId('watchlist.row', symbol)))) {
  el.setAttribute(name, value)
}
```

`testIds.props` gives `{ 'data-testid': … }`, or a frozen `{}` when stripped.

The flag is a module, not a runtime lookup: the adapters resolve the package's `lib/flag.js` to
`flag.strip.js` or `flag.keep.js`, so the lane the build chose is the lane the bundle runs — in
every output format, in library builds, and with no `process.env` in sight. A pipeline that wires
no adapter can still pick the lane the ordinary way: `lib/flag.js` reads `process.env.PE_TESTIDS`
and `process.env.NODE_ENV` as literal expressions, so a `define` for either one is folded by the
bundler. That is runtime mode, and the table in [Lane B](#lane-b--templates-runtime-mode) is what it
produces.

---

## Troubleshooting

| You see | Meaning | Fix |
|---|---|---|
| `UNSAFE_SPREAD` on a `<div>` | an opaque spread can carry `data-testid` | wrap it: `{...omitTestIdAttribute(rest)}` |
| `UNSAFE_SPREAD` on a component, in a module no tsconfig includes | `forward` names a component, and no tag resolves there: only a function or class the module declares around the tag and names only as a JSX tag or in a type is taken for another component. Next.js's default tsconfig includes no `.js`, so a JavaScript `pages/_app.js` spreading `pageProps` is one | add the module to a tsconfig's `include` and wrap the spread, `{...omitTestIdAttribute(rest)}`, or enumerate the props: `{...{ href: rest.href }}` |
| `RAW_ATTRIBUTE` | you wrote `data-testid="…"` (any case) or `setAttribute` | use the stamp / `testIds.value` |
| `MACRO_NOT_LAST` | another spread follows the stamp | move the stamp to the last spread |
| `MACRO_KEY_TYPE` / `MACRO_KEY_FORM` | the second argument is not a `string` local | `const rowId = String(x)` first |
| `MACRO_NON_DOM` | the stamp is on `<MyComponent>` | move it to the element the component renders, or name the component in `forward`; a tag typed as tag names (`'h1' \| 'h2'`) takes it |
| `MACRO_ALIAS` | `const s = testIdProps` | call the macro inline |
| `LEGACY_DECLARATION` | a `defineTestId` from 1.x is still there | replace with a stamp / `stampId` |
| Test can't find the element | the registry is stale, or the value is E2E-only | `npx generate-registry check`; build with `PE_TESTIDS=on` |
| `data-testid` still in production | the module that declares it was bundled without the adapter, so the lane flag never reached it | see [Environment variables](#environment-variables--the-whole-matrix) |
| Nothing renders at all | the plugin is not in `plugins`, or `types` is not set | run the real build, not just `tsc` |

## Environment variables — the whole matrix

Two different questions get confused here, so keep them apart:

- **The mode** (macro or runtime) is *never* chosen by an environment variable. It is chosen by
  your build config: the plugin is in `plugins`, or it is not.
- **The lane** (does the attribute appear?) is chosen by one variable, `PE_TESTIDS`:

| Value | Effect | Where it is read |
|---|---|---|
| `PE_TESTIDS=on` | emit, even in a production build (the E2E lane) | the plugin, at build time; `TEST_IDS_ENABLED`, at run time |
| `PE_TESTIDS=off` | strip, even in a dev build | the same two places |
| unset | `vite dev` emits, `vite build` strips (macro mode) / `NODE_ENV` decides (runtime mode) | — |

`NODE_ENV` is only the fallback *in Node* (tests, SSR, the CLI):
`TEST_IDS_ENABLED = PE_TESTIDS override ?? NODE_ENV !== 'production'`. In a bundle the environment
is irrelevant: the adapters hand the graph a constant variant of the flag module, so `PE_TESTIDS`
is read once, by the build, and the artifact cannot disagree with it.

Measured on a one-component fixture, macro mode, `vite build`:

| `PE_TESTIDS` | `--mode` | `pe1.` in the bundle | Meaning |
|---|---|---|---|
| unset | `production` | 0 | stripped |
| unset | `development` | 0 | a **build** always strips, whatever the mode |
| `on` | `production` | 1 | E2E lane: the override wins |
| `off` | `development` | 0 | unchanged, already stripped |

And in `vite dev` the stamp is rewritten to `stampProps(...)` before it reaches the browser, so
dev always emits — no variable involved.

### What ships, per mode

| Mode | Lane | `data-testid` in the DOM | Bundle |
|---|---|---|---|
| Macro | `vite dev` | present | value + codec |
| Macro | `PE_TESTIDS=on vite build` | present | value + codec |
| Macro | `vite build` | absent | **nothing** — 222 bytes measured, zero `pe1.` |
| Runtime | `vite build` | absent | value builder + `pe1.` codec — 6 850 bytes measured, `pe1.` present |

**Macro mode strips the bundle; runtime mode strips the attribute.** If bundle size or a strict
artifact scan is the requirement, use macro mode.

## The generated module

`generate-registry generate` writes one file (default `src/testIds/registry.generated.ts`):

```ts
export const testIdAttribute = 'data-testid'

export const ids = {
  board: { header: stampId('board.header') },            // TestId<'board.header'>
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

**Path** — dot-separated lowercase ASCII: `board.grid`, `watchlist.row`. Empty segments,
`__proto__` / `constructor` / `prototype`, leaf-vs-branch conflicts and duplicate declarations are
errors. File name, line and render order never affect the ID.

**Key** — second argument, always a `string`-typed local binding. A runtime `undefined` never
turns into the static value: it throws. U+0000 throws too (it has no CSS spelling).

**One site per path**, in whichever of the three forms you use.

## Diagnostic codes

| Code | Meaning |
|---|---|
| `MACRO_NON_DOM`, `MACRO_NOT_LAST`, `MACRO_ALIAS`, `MACRO_SHADOWED`, `MACRO_MULTIPLE`, `MACRO_CALL_POSITION` | the stamp is in an unsupported position |
| `MACRO_PATH_NOT_LITERAL`, `MACRO_INVALID_PATH`, `MACRO_NO_ARGUMENTS`, `MACRO_TOO_MANY_ARGUMENTS` | the path is not a well-formed literal |
| `MACRO_KEY_FORM`, `MACRO_KEY_TYPE`, `MACRO_KEY_BINDING` | the key is not a string-typed binding live at the stamp |
| `MACRO_RUNTIME_IMPORT`, `MACRO_REGISTRY_IMPORT` | app code pulled the package runtime or the registry into a bundle |
| `RAW_ATTRIBUTE`, `UNSAFE_SPREAD` | a hand-written attribute, or an unwrapped opaque spread |
| `SIDE_EFFECT`, `TESTID_IN_BUSINESS_CODE` | an argument with side effects, or an ID read as application state |
| `RETAINED_ATTRIBUTE`, `RETAINED_TEST_ID`, `UNANALYZED_MODULE` | a production artifact still carries the attribute, a value, or a module the scan could not read |
| `DUPLICATE_PATH`, `DUPLICATE_VALUE`, `DUPLICATE_KIND` | the registry cannot be generated unambiguously |
| `LEGACY_DECLARATION` | a 1.x declaration is still in the tree |
| `UNRESOLVED_FORWARD` | a `forward` entry names a module or an export the project cannot resolve |
| `MACRO_OUT_OF_PROJECT`, `MACRO_SCRIPT_MODULE` | the stamp is in a module the registry is not generated from: one no tsconfig includes, or, on Next.js, a `.js` module |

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

The v2 surface, as `2.2.0` ships it:

| Entry | Exports |
|---|---|
| `/stamp` | `stampId`, `stampProps`, `stampSelector`, `stampExactSelector`, `stampFamilySelector`, `parseStampValue`, `encodeStampValue`, `validateStampPath`, `validateStampKey`, `isStampPath`, duplicate probes, `STAMP_VALUE_PREFIX`, `STAMP_KEY_SEPARATOR`, `STAMP_RESERVED_SEGMENTS`, `TEST_ID_MACRO_NAME`, types `TestId` / `StampKeyArgument` / `ParsedStamp` |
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

## Deliberate non-goals

- No JSON manifests, no generator config, no options you must set.
- No framework or bundler in the core — Vite, esbuild, Next.js, webpack, Rsbuild, Nuxt and Angular are adapters over one transform.
- No new public names in 2.0: it deleted and restructured. 2.1 adds the Next.js adapter and `forward`. 2.2 adds the webpack, Rsbuild, Nuxt and Angular adapters.
- No dual lane, no `strip: 'strict'` opt-in.
- No custom attribute names in macro mode (`data-testid` is fixed).
- No dynamic paths: a path is a literal, a key is a value.

## FAQ

**Do `{...testIdProps('p')}` and `testIds.value(stampId('p'))` do the same job?** They produce the
same `pe1.` value, but they are different modes: the stamp is removed at build time and leaves
nothing; the runtime form depends on a flag at run time and keeps the codec in the bundle. In
macro mode the attribute form is a build error, so you cannot mix them anyway.

**Why is `omitTestIdAttribute` an import while the stamp is not?** The stamp is a compile-time
macro; the helper is real runtime code that must filter props a caller passed. The import is also
how the compiler proves which function you called.

**Does the package ship code to production?** In macro mode, nothing. In runtime mode, only what
your own code imports.

**License** MIT
