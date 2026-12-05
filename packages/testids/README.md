# @playwright-elements/testids

[![npm version](https://img.shields.io/npm/v/@playwright-elements/testids.svg)](https://www.npmjs.com/package/@playwright-elements/testids)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

> Zero-dependency, type-safe **test ID generation** and **production stripping** for Playwright and beyond.

`@playwright-elements/testids` is a standalone toolkit extracted from
[`playwright-elements`](https://github.com/DanteUkraine/playwright-elements). It
gives you a single, shared source of truth for every `data-testid` value in your
application — the same registry that stamps attributes in your components is the
one your tests query against — with **compile-time type safety** and
**build-time removal of test IDs from production bundles**.

It has **zero runtime dependencies**. Install it in production application code
(React/Vue/Angular components, shared ID registries) or in unit tests without
pulling Playwright, lodash, or any browser automation stack into `node_modules`.

---

## Table of contents

- [Why this exists](#why-this-exists)
- [Features](#features)
- [Installation](#installation)
- [Quick start](#quick-start)
- [Declaring IDs with `defineTestId`](#declaring-ids-with-definetestid)
- [Generating a typed registry: `generate-registry`](#generating-a-typed-registry-generate-registry)
- [Scoped selectors (`/registry`)](#scoped-selectors-registry)
- [Strict production builds (Vite)](#strict-production-builds-vite)
- [The model in one minute](#the-model-in-one-minute)
- [Core concepts](#core-concepts)
  - [The `TestId` branded type](#the-testid-branded-type)
  - [The `IdFactory`](#the-idfactory)
  - [The strippable attribute](#the-strippable-attribute)
- [Production stripping](#production-stripping)
  - [How the decision is made](#how-the-decision-is-made)
  - [Why standard transforms cannot strip the spread form](#why-standard-transforms-cannot-strip-the-spread-form)
  - [Emission helpers](#emission-helpers)
  - [Verifying stripping](#verifying-stripping)
- [What's new in 1.1.0](#whats-new-in-110)
- [API reference](#api-reference)
  - [Entry points](#entry-points)
  - [ID builders](#id-builders)
  - [Declarative declarations (v1.1.0)](#declarative-declarations-v11)
  - [Emission helpers](#emission-helpers-1)
  - [Strippable attributes](#strippable-attributes)
  - [Selectors](#selectors)
  - [Registry scopes (`/registry`)](#registry-scopes-registry)
  - [Vite plugin (`/vite`, node-only)](#vite-plugin-vite-node-only)
- [Framework integration](#framework-integration)
- [Complete example](#complete-example)
- [Best practices](#best-practices)
- [Migration from string-based IDs](#migration-from-string-based-ids)
- [TypeScript configuration](#typescript-configuration)
- [Relationship to `playwright-elements`](#relationship-to-playwright-elements)
- [License](#license)

---

## Why this exists

Plain string test IDs (`data-testid="submit-button"`) are brittle: they are
duplicated between application code and tests, drift apart silently, resist
refactoring, and offer no IDE support. This package replaces them with a
**typed registry** where every ID exists in exactly one place, is checked by the
compiler, and is removed from production automatically.

Three concerns are kept separate and explicit:

| Concern | Responsibility | Tools |
| --- | --- | --- |
| **Build** an ID value | Produce a stable, collision-resistant string | `sid`, `factory`, `bareFactory`, `ns`, `unsafeId` |
| **Emit** an attribute | Stamp `data-testid` onto the DOM (or not) | `testIdProps`, `testIdValue`, `createStrippableAttribute` |
| **Read** an attribute | Build a CSS selector that matches the ID | `testIdSelector`, `testIdPrefixSelector`, ... |

The read side never strips: the ID *value* is identical in every build mode, so
a unit test (jsdom), a runtime query, and an e2e spec can all share one selector
builder.

## Features

- **Type-safe IDs** — a branded `TestId<K>` type stops you from mixing an
  `auth.username` ID with a `nav.link` ID at compile time, while plain strings
  are still rejected.
- **Factories for dynamic IDs** — `factory('btn')` produces `btn-submit`,
  `btn-cancel`, ... and exposes its `.prefix` for prefix selectors.
- **Collision detection at load time** — `assertNoPrefixCollisions()` throws if
  a factory prefix would accidentally match a static ID (e.g. `idx-consent`
  matching `idx-consents`).
- **Production stripping** — `data-testid` attributes are removed from
  production builds via a build-time-foldable flag, *including* the spread form
  that standard React transforms cannot strip.
- **Universal strippable primitive** — `createStrippableAttribute('data-qa')`
  gives the same emit/strip machinery to any attribute, not just `data-testid`.
- **Zero-dependency selectors** — `testIdSelector(id)` returns the CSS string
  `[data-testid="..."]` with no Playwright installed; works in jsdom, vitest, and
  runtime code.
- **Zero runtime dependencies** — no Playwright, no lodash, no browser stack.

## What's new in 1.1.0

- **`defineTestId` declarations** — declare each ID next to its component; the
  value is the deterministic kebab-case of the path, the brand is the path (or
  explicit `kind` / `kindMode: 'generic'`). See
  [Declaring IDs with `defineTestId`](#declaring-ids-with-definetestid).
- **`generate-registry` CLI** — no JSON manifests, no generator config:
  `npx generate-registry` scans the TS project and writes a typed
  `registry.generated.ts` (`ids`, `selectors`, `selectorScopes`,
  `testIdAttribute`, `keys`); `check` is the read-only CI gate; `migrate` and
  `discover` cover legacy registries and JSX inventory. See
  [Generating a typed registry](#generating-a-typed-registry-generate-registry).
- **Scoped selectors** via `defineTestIdScope` in `/registry`. See
  [Scoped selectors](#scoped-selectors-registry).
- **Strict production builds** — `testIdsPlugin({ strip: 'strict' })` from
  `/vite` removes test-ID code *and metadata* from the bundle, not just the DOM
  attribute. See [Strict production builds (Vite)](#strict-production-builds-vite).
- **Agent guide** — `AGENTS.md` in this package (shipped in the npm tarball)
  is the exhaustive machine-readable reference: full CLI contract, exit codes,
  diagnostic catalog, recipes.

## Installation

```bash
npm install -D @playwright-elements/testids
```

Release candidate (published with the `rc` dist-tag while 1.1.0 is in RC phase):

```bash
npm install -D @playwright-elements/testids@rc
```

Because there are no runtime dependencies, it is also safe to install as a
production dependency when your application components import it directly:

```bash
npm install @playwright-elements/testids
```

Validated against Vite 8.4.1, `@vitejs/plugin-react` 6.3.1, React 19.3.1 and
TypeScript 6.0.3 on Node 22/24/26 (Linux, macOS, Windows). The peer ranges stay
open (`vite >= 5`, `typescript >= 5`): those are the versions the adapter and the
CLI are tested against, not a restriction on what you may install.

## Quick start

```typescript
import {
  sid, factory, bareFactory, ns, unsafeId,
  testIdProps, testIdValue,
  assertNoPrefixCollisions,
  testIdSelector, testIdPrefixSelector,
  createStrippableAttribute,
} from '@playwright-elements/testids';
import type { TestId, IdFactory } from '@playwright-elements/testids';

// 1. Define a single registry of IDs.
const ids = {
  nav: {
    logo: sid<'nav.logo'>('nav-logo'),
    item: factory<'nav.item'>('nav-item'),
  },
  form: {
    username: sid<'form.username'>('username-input'),
    submit: sid<'form.submit'>('submit-button'),
  },
  ruleRow: bareFactory<'rules.row'>(),
} as const;

// 2. Catch prefix collisions at module load time.
assertNoPrefixCollisions(ids);

// 3. Stamp attributes in components (stripped in production builds).
//    React / JSX spread. A property read has to be computed before the element:
//    the strict Vite adapter deletes the stamp together with its argument and
//    reports SIDE_EFFECT for what it cannot prove safe.
const submitId = ids.form.submit;
<button {...testIdProps(submitId)}>Submit</button>
//    Angular / Vue bound form:
//    <div [attr.data-testid]="testIdValue(ids.form.username)"></div>

// 4. Query in any environment (no Playwright needed).
container.querySelector(testIdSelector(ids.form.submit));
// -> container.querySelector('[data-testid="submit-button"]')

container.querySelectorAll(testIdPrefixSelector(ids.nav.item));
// -> container.querySelectorAll('[data-testid^="nav-item-"]')
```

## Declaring IDs with `defineTestId`

Since 1.1.0 you declare a test ID next to the component that owns it — no JSON
manifest, no generator config. `defineTestId` is an ordinary typed runtime
function and, at the same time, a statically analyzable declaration for the
`generate-registry` CLI.

```tsx
import { defineTestId, testIdProps } from '@playwright-elements/testids';

const retryId = defineTestId('weather.retry', { type: 'factory' });
const locationId = defineTestId('weather.locationName');

export function WeatherCard({ cardId, city, retry }: {
  cardId: string;
  city: string;
  retry: () => void;
}) {
  return (
    <section {...testIdProps(defineTestId('weather.hero', { type: 'factory' })(cardId))}>
      <p {...testIdProps(locationId)}>{city}</p>
      <button {...testIdProps(retryId(cardId))} onClick={retry}>Retry</button>
    </section>
  );
}
```

- `static` (default) returns `TestId<K>`; `factory` returns an `IdFactory<K>`
  with `.prefix`; `bare` returns an `IdFactory<K>` with an empty prefix
  (`bare(0)` → `'0'`).
- The DOM value / prefix is derived deterministically from the path in
  kebab-case: `weather.locationName` → `weather-location-name`,
  `marketWatchlist.row` → `market-watchlist-row`. Explicit `value` (static) and
  `prefix` (factory) override it.
- The brand defaults to the path. `kind: 'market-watchlist.row'` overrides it
  (`kind: 'string'` means `TestId<'string'>`); `kindMode: 'generic'` keeps the
  generic `TestId<string>`. `kind` and `kindMode` are mutually exclusive.
- Declarations are recognized at top level, inside a component body, in a
  shared `*.testids.ts` module, or inline as above. Importing the same symbol
  from several components is one declaration; two independent declarations of
  the same path are a diagnostic. A local function shadowing the helper name is
  not a declaration.
- Options accept only a static grammar (literals, arrays, literal objects,
  `as const` / `satisfies`); computed values produce a coordinate diagnostic.
  `aliases`, `keySamples`, `keyCodec`, `note`, `sharedKind` are supported as
  documented below.

## Generating a typed registry: `generate-registry`

The package ships a `generate-registry` bin (compiled JavaScript with a
shebang; works on Node ≥ 22 and Bun, from npm scripts or `npx`):

```bash
npx generate-registry            # scans the nearest tsconfig project (fallback: src/)
npx generate-registry check      # CI: read-only, exit 1 when out of date or missing
npx generate-registry --project packages/app/tsconfig.json --out packages/app/src/registry.generated.ts
# a solution-style root tsconfig (files: [] + references) is followed
# automatically: each referenced project is analyzed with its own path/alias
# resolution, so reference order never changes the generated registry
npx generate-registry --attribute data-pw --no-selectors
npx generate-registry migrate --from src/testIds/index.ts   # legacy ids registry -> declarations
npx generate-registry discover   # JSX inventory: registered | candidate | missing | unresolved
npx generate-registry --version  # script-friendly version print
```

For use in npm scripts, the bin resolves through `node_modules/.bin` like any
other CLI tool; `generate`/`check` keep stdout empty on success, so they compose
in pipelines:

```json
{
  "scripts": {
    "testids": "generate-registry",
    "testids:check": "generate-registry check"
  }
}
```

```bash
npm run testids && npm run testids:check   # 0 ok / 1 drift / 2 bad input / 3 I/O or lock
```

No JSON manifest and no generator config are needed. Default output is
`src/testIds/registry.generated.ts`. The generated module exports:

```typescript
import { ids, selectors, selectorScopes, testIdAttribute, keys } from './testIds/registry.generated';

ids.weather.hero('w1');                    // 'weather-hero-w1' (typed TestId<'weather.hero'>)
selectors.weather.hero.exact('w1');        // '[data-testid="weather-hero-w1"]'
selectors.weather.hero.family();           // '[data-testid^="weather-hero-"]'
selectorScopes.weatherHeroLocation({ parentKey: 'w1' });
// { parent: '[data-testid="weather-hero-w1"]', target: '[data-testid="weather-location-name"]' }
```

- `static` entries get `exact()`; factories get `exact(key)` + `family()`;
  `bare` gets only `exact(key)`.
- Emission is deterministic (byte-identical across runs and declaration
  order); unchanged output is not rewritten (mtime preserved); `check` never
  creates files. Exit codes: `0` success, `1` check drift, `2` invalid
  arguments/declarations/incomplete migration, `3` I/O or lock.
  `--format text|json` controls diagnostics; data goes to stdout, diagnostics
  to stderr.
- Validation catches duplicate paths/brands/static values, leaf-vs-group
  conflicts, prefix collisions against the real `prefix + '-'` selector
  semantics (directed `aliases` with a reason resolve them), key-sample
  collisions (`1` vs `'1'`), composite `keyCodec` v1 tuples
  (`keys.weather.sparkPoint('BTC', 42)` → `v1s3:BTCn2:42`), and scope
  cycles/duplicates.
- The generated values match the runtime `defineTestId` byte for byte (one
  shared kebab-case normalization), so JSX and the registry never drift.

## Scoped selectors (`/registry`)

Declare a parent → target relationship once; the generator emits a typed
`selectorScopes` entry:

```typescript
import { defineTestIdScope } from '@playwright-elements/testids/registry';

export const weatherHeroLocation = defineTestIdScope({
  name: 'weatherHeroLocation',
  parent: 'weather.hero',            // dot-path or string[]
  target: 'weather.locationName',
  // parentMode / mode: 'exact' | 'family' (family requires a factory)
});
```

The test narrows the search to `parent`:
`page.locator(selectorScopes.weatherHeroLocation({ parentKey: 'w1' }).parent)`.
In the full `playwright-elements` package the same works with
`$byTestId(ids.weather.hero('w1')).with({ locationName: $byTestId(ids.weather.locationName) })`
— see `playwright-elements/testIds/registry` for the re-export.

## Strict production builds (Vite)

The default mode strips only the DOM attribute. For a build that also removes
test-ID *metadata* (values, prefixes, registry keys, scope metadata) from the
bundled JavaScript, add the strict Vite plugin. Production then carries no test
attributes at all, so application logic must never read one: key an animation or
a persisted state by an identifier you own (`data-card-id`, a store key), never
by `element.dataset.testid` or `getAttribute('data-testid')` - that read works in
the E2E lane and compares `null` in production, which is how a drag-and-drop
board reorders the wrong card. Pass your own attribute from the component, read
it where the logic needs an identity, and let the stamp stay a test hook:

```typescript
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { testIdsPlugin } from '@playwright-elements/testids/vite';

export default defineConfig({
  plugins: [testIdsPlugin({ strip: 'strict' }), react()],
});
```

The plugin transforms the AST before JSX lowering: supported `testIdProps`
spreads, `testIdValue` bindings, `defineTestId`/`defineTestIdScope`
declarations, stamp-only bindings built from a registry (generated or
hand-written `sid`/`factory`), and their now-unused imports are removed;
`onClick`, `key`, `ref`, ARIA and other spreads keep their order. A raw
`data-testid` (or the configured `attribute`), a spread object literal whose key
is computed at runtime (it could be the policed attribute), the attribute written
in the HTML entry, a test ID used in business logic, an expression with an
unproven side effect, or a value that still reaches a chunk without being
application data (`RETAINED_TEST_ID`) **fails the build** with `file:line:col`
diagnostics. Property forwarding (`{...props}`) stays legal, and the artifact
scan is collision-aware: a CSS class that spells the same string as a test ID
value is not residue, while the attribute name is refused unconditionally. Published source maps never return the removed text
(`sourcesContent` is nulled, `names` cleared *and* every segment's name index
rewritten, so the map stays decodable) — external and inline maps alike. Flag priority matches the
runtime emitter: `PE_TESTIDS=on` keeps attributes even in a production build
(E2E lane), `PE_TESTIDS=off` strips even in dev, otherwise stripping applies
to `vite build` only. The DOM-only mode above remains available for other
bundlers; a webpack/Babel adapter is a future addition.

A stamp argument is deleted with the stamp, so it must be provably deletable:
literals, reads of bindings and of data fields, plain data, and calls to the
package's own pure builders (`defineTestId`, `sid`, `factory`, `ns`,
generated-registry projections) whose arguments are deletable in turn - the
arguments of every call in the chain, not only the outermost one. Reading a field
is not an effect: `ids.card.shell(entry.id)` and
``ids.crypto.sparkPoint(`${symbol}-${point.openTime}`)`` are legal, and the
adapter resolves the property so that it refuses only what really runs code - a
`get id()` accessor, a call to your code, `await`, `new`, an assignment, `++` or
`delete`. The proof follows the *value*, because a type describes the shape of a
result and not how it is produced: a getter is caught when the object is a local
literal (`const row: { id: string } = { get id() { ... } }`), when a local
function returns it (`getRow(): { id: string }`), when it is installed after the
fact (`Object.defineProperty(row, 'id', { get })`, `Object.assign`, `delete
row.id`, a property write - a `const` keeps its binding, not its contents), when
it reaches a child through props, and off an instance of a local class whose
constructor returns anything but `this` or installs an accessor on it - directly
(`Object.defineProperty(this, 'id', { get })`), through an alias of `this`,
through a helper the constructor passes `this` to (`install(this)`, local OR
imported, or a namespace member `helpers.install(this)`), or through a
function the constructor actually invokes at
construction (an IIFE or a called local arrow; a merely declared closure runs
later; a plain non-arrow function has its own receiver - `undefined` in a
module - so its `this` is not the instance, while an arrow captures it; direct
or mutual recursion terminates the walk instead of overflowing it) - while
a plain `readonly` field still reads as data. A child is whatever its JSX tag resolves
to, so `function View(…)` and `const View = (…) => …` share their call sites, and
the value a prop carries is followed by name through an explicit attribute, a
forwarded props object (`<View {...props} />`) and a literal spread
(`<View {...{ row }} />`) alike. A conversion is refused the same way: an
implicit `toString` of a non-primitive inside a template, `obj + ''`, a
substitution of an `any`/`unknown` value (neither proves a primitive), a key
expression computed inside a literal, and every operator that converts an
operand - unary `+`, `-`, `~` and arithmetic, relational, equality and bitwise
operators - which is why `retryId(+value)` with a `valueOf()` is refused. Those are rejected with `SIDE_EFFECT`
pointing at the exact sub-expression. Hoisting does not buy safety here - the
`const` would go with the stamp - so pass a plain value, or keep the read in code
that survives (`{label}`, a prop, state). A
declaration reached through an alias, namespace import or re-export chain is
still matched, and a read of it outside a stamp fails with
`TESTID_IN_BUSINESS_CODE` at the usage line. When the last imported name of a
module goes, the import keeps evaluating it (`import './x';`) unless the module
is this package, a generated registry, or a package that declares
`"sideEffects": false`. The module counts as effect-free only when it can do
nothing but declare: a namespace (an IIFE whose exported consts are assigned on
import), a computed class member name, a decorator, an enum member initialiser, a
static block, an update expression or `delete` inside one (`static { state.value++
}` writes at definition), a default or a computed key inside a binding pattern
(`const { title = (document.title = 'x') } = config` runs on import) and a
top-level `if` all keep the import alive.

The analysed set is the Vite module graph, not the tsconfig file list: files
reached through `import.meta.glob(...)` or a template/concatenated `import()`
with a static directory prefix are analysed and stripped like statically
imported ones, and the build only refuses what it cannot read at all — a query
import such as `?raw`/`?url`, whose source ships verbatim.

Two consequences worth knowing before a release:

- A binding that only removed stamps read is removed with them - a local `const`
  computed from the generated registry (`const key = keys.items.row('BTC', 42)`)
  as well as a read from a hand-written registry
  (`const titleId = ids.hero.title`). The registry module and the package entry
  then leave the bundle instead of shipping alongside a stripped DOM. A value
  your own code reads is not a test ID anymore: the build stops with
  `TESTID_IN_BUSINESS_CODE` at the usage line. Removal is driven by the stamps,
  never by the absence of references: a declaration nothing reads is left where
  it is, so an unrelated export cannot disappear from a build that contains no
  stamps at all. A binding whose only readers were the deleted stamps and whose
  initializer writes (`const key = row(label += ' After')`) is refused with
  `SIDE_EFFECT` rather than trusted to the bundler's tree-shaking.
- A hand-written registry is recognised by positive evidence - at least one leaf
  built by a package builder (`sid`, `factory`, `bareFactory`, `unsafeId`, `ns`,
  `defineTestId`), or a `*.testids.ts` module - and never by its shape. A
  module-level config object of plain data (`WHITELIST_DOMAINS`, `feedUrls`,
  `defaults`) is your data, not a registry, and reading it in the UI is not
  `TESTID_IN_BUSINESS_CODE`. If you keep IDs in a plain object, name the module
  `*.testids.ts` to opt in.
- In a Vite **library build** the entry module's exported declarations are the
  package itself: `export const version`, `export default defaults`, a later
  `const title = ...; export { title }` and a re-export from another module
  (`export { title } from './config'`) and anything they read are kept, because a
  library has no consumer code to keep them alive. Stamps inside the same entry
  are still stripped. The post-transform net reads positions, not names: a
  clause that re-exports from a module binds from that module, so removing the
  matching local import is not a dangling read.
- A raw attribute can also arrive through a spread: an inline literal
  (`{...{'data-testid': x}}`), a computed but statically known key
  (`{...{['data-testid']: x}}`), a nested spread, a const-bound local object, an
  object a local helper returns (`{...attrs()}`), and a value chosen at the call
  site by a conditional or a `&&`/`||`/`??` chain (`{...(ready ? attrs() : {})}`)
  are all resolved and refused (`RAW_ATTRIBUTE`). Every member kind is read, so a
  computed accessor (`{ get [key]() {} }`) is a key the build cannot exclude, not
  a member to skip. A key only counts as known when a `const` fixes it, and a
  numeric key is known: `{ 0: 'Ready' }` is the name `"0"`, while `let key =
  'data-safe'` that is reassigned before the element is a computed key. A local
  `let`/`var` object is refused as a whole - its initialiser is not what the
  element renders. A write into an object a spread reads after its declaration is
  refused too (`RAW_ATTRIBUTE` naming the write): through a local function's
  parameter at its real position, including a rest parameter (`decorate(...items)`
  with `items[1][key] = v` hits only the SECOND argument of
  `decorate(attrs, other)` - the static element index selects the argument, while
  a runtime index keeps every argument from the rest position on suspect), a
  rest write forwarded through a nested call maps to the actual argument index,
  a static tuple spread at the call site (`decorate(...args)` with
  `args = [other, attrs] as const`) maps the element index onto the tuple's
  element, and namespace members (`helpers.decorate(...)`), re-export chains and
  import cycles resolve the same as named imports (cycle summaries settle to a
  fixpoint), and
  through a setter for the written key whose body can add the attribute - every
  spelling of the write runs the setter (`attrs.title = v`, `attrs['title'] = v`,
  `Reflect.set(attrs, 'title', v)`), and the setter's effect may pass through a
  helper it calls with `this` (local or imported). An object the build cannot read (a
  parameter, an import, a call into another module) stays legal here; the
  artifact scan is what covers it.
- Attribute names and object keys are compared the way the DOM compares them, so
  `DATA-TESTID` in JSX or `'DATA-TESTID'` in a spread key is the policed
  attribute, in any position or spelling.
- The HTML entry is read as HTML: an attribute name counts only in the name
  position, so `title="data-testid is reserved"` is a value and a text node that
  mentions `data-testid` is text, while the content of the raw-text elements
  (`textarea`, `title`, `style`, `script`, `xmp`, `iframe`, `noembed`,
  `noframes`, `plaintext`) is never markup (a sample inside one of them is
  legal; `<plaintext>` has no end tag, so everything after it is text).
  `<noscript>` is NOT raw text here: with scripting disabled the browser parses
  its content as markup, so its attributes become real DOM and are scanned. A
  `DATA-TESTID` written in `index.html` still fails with `index.html:line:col` -
  and the final HTML asset is scanned in memory in `generateBundle` (`order:
  'post'`, after every `transformIndexHtml` hook ran — so a post-order injection
  is caught even with `build.write: false`). A plugin whose own `generateBundle`
  runs after ours and rewrites `bundle['index.html'].source` is still caught by
  the `closeBundle` re-scan where all hooks share one bundle object (rollup, Vite
  5.4.21; with several rollup outputs EVERY output's bundle is re-scanned, not
  only the last one), and `writeBundle` scans every emitted file on disk on both
  engines as the backstop. Boundary: on rolldown-vite (Vite 8) with `build.write: false` a
  later `generateBundle` hook mutates its own bundle copy, which reaches the
  returned `output` but is invisible to earlier plugins - programmatic consumers
  scan the returned `output` for the attribute themselves (see `docs/test_ids.md`).
  The same `closeBundle` pass re-sanitizes every captured bundle's source maps
  (`chunk.map.sourcesContent`, the serialized `.map` asset, inline
  `sourceMappingURL` payloads): on rollup (Vite 5.4.21) a late post-`generateBundle`
  hook cannot put removed source text back into the returned output either (also
  with `build.write: false`, in every one of several outputs); on rolldown-vite
  (Vite 8) the returned output stays outside the API, while the files written to
  disk are cleaned in `writeBundle` on both engines.
  The same
  holds for HTML and SVG files under `public/` (symlinked directories included),
  which Vite copies to the output after `generateBundle` and which are scanned
  as sources (`public/…:line:col`); `build.copyPublicDir: false` disables the
  scan because nothing is copied. In a multi-page build the analysis starts at
  the module scripts of every HTML input, so `<SCRIPT SRC=/src/x.tsx>` (any case,
  quoted or not) is covered, a page-relative `src="./main.tsx"` in
  `admin/index.html` resolves to `admin/main.tsx` while `/src/x.tsx` resolves
  against the Vite root, and a file no page imports is never analysed. The scan
  reads the file as HTML: a `<script>` inside a comment never loads, the content
  of the raw-text elements is text (a `<script src=...>` inside a `<textarea>` is
  a sample, not an entry), attribute
  values are parsed as values (a `data-note` value that mentions `src=...` is not
  a `src`; `data-src` is not a `src` either), and a query on the `src`
  (`/extra/main.tsx?v=1`) is not part of the file path. Attribute values are
  decoded as the browser decodes them (`/extra/side&#46;ts` loads
  `/extra/side.ts`), and every `src` and inline-module import resolves the way
  Vite resolves it: `resolve.alias` applies and a plain query is cache busting,
  while Vite's special queries (`?raw`, `?inline`, `?url`, `?worker`) keep the
  file OUT of the analysed graph on purpose - it ships verbatim and fails as
  `UNANALYZED_MODULE`. An inline module script
  (`<script type="module">import "/extra/side.ts"</script>`) is bundled by Vite
  as a module of the page, so its static imports join the graph too: a module
  Vite bundles outside `tsconfig.include` is still analysed instead of failing
  as `UNANALYZED_MODULE`; but an inline module that writes a literal HTML tag
  carrying the attribute (`innerHTML += '<p data-testid="…">'`) is refused with
  `RETAINED_ATTRIBUTE` at `index.html:line:col` (every string literal of an
  emitted chunk is read as HTML for the same reason), while a plain text mention
  of the name is not an attribute use.
- One statement is decided once. Two declarators in one `const` can leave through
  different passes (a `defineTestId` declaration and a stamp-only key): either
  every declarator goes and the statement goes with them, or the survivors keep a
  valid list.
- The last line of defence is the artifact itself: the plugin knows every ID the
  declarations and builder calls can emit and refuses to write a chunk that still
  contains one, naming the declaration and the file (`RETAINED_TEST_ID`). The
  policed attribute name is refused the same way (`RETAINED_ATTRIBUTE`), which is
  what catches a spread built at runtime - a value the analysis cannot read. A
  literal collision with your own data is the one case it cannot tell apart - set
  `verify: 'off'` there (default is `'artifacts'`).
- A stamp that omits the attribute name is rejected with `UNSAFE_STAMP` when
  `attribute` is configured to something other than `data-testid`: the runtime
  default would emit an attribute the strict build does not police. Pass the
  configured name explicitly.

## The model in one minute

```text
            build                          emit                          read
   sid('submit-button')          testIdProps(id)            testIdSelector(id)
   factory('btn')('submit')  -->  { 'data-testid': id }  -->  '[data-testid="..."]'
   bareFactory()(123)            or frozen {} (stripped)    (never stripped)
```

- **Build** produces a `TestId` (a branded string). The value is stable and
  mode-independent.
- **Emit** decides whether the attribute reaches the DOM. When stripping is on,
  `testIdProps()` returns a frozen empty object and `testIdValue()` returns
  `undefined`, so the attribute is absent — not merely empty.
- **Read** always produces the same CSS selector string, regardless of mode.

---

## Core concepts

### The `TestId` branded type

`TestId<K>` is a branded `string`. The brand (`__testIdBrand: 'pe/testids'`) is
**structural**, so two installed copies of this package produce interoperable
types — a realistic hoisting outcome. The optional `Kind` parameter gives
light category grouping and IDE autocompletion; it is **covariant**, so
`TestId<'button'>` is assignable to `TestId<string>` but not vice versa. Plain
strings are rejected because they lack the brand.

```typescript
import { sid, type TestId } from '@playwright-elements/testids';

type ButtonId = TestId<'button'>;
type ContainerId = TestId<'container'>;

const submit: ButtonId = sid('submit-button');
const main: ContainerId = sid('main-container');

// Type error: cannot assign ContainerId to ButtonId.
// const wrong: ButtonId = main;

// The Kind parameter is optional — omit it when you don't need per-id typing.
const simple = sid('submit-button'); // TestId<string>
```

### The `IdFactory`

An `IdFactory` generates IDs with a consistent prefix and exposes its `.prefix`
for prefix-based selectors without duplicating the prefix string.

```typescript
import { factory, type IdFactory } from '@playwright-elements/testids';

const button = factory<'button'>('btn');

button('submit'); // 'btn-submit' as TestId<'button'>
button('cancel'); // 'btn-cancel' as TestId<'button'>
button.prefix;    // 'btn'
```

### The strippable attribute

A `StrippableAttribute` bundles the emit/read pair for one HTML attribute. The
canonical instance for `data-testid` is exported as `testIds`; build your own
with `createStrippableAttribute('data-qa')` for custom attributes.

```typescript
import { testIds, createStrippableAttribute } from '@playwright-elements/testids';

testIds.attribute;          // 'data-testid'
testIds.enabled;            // true in dev/test, false in a stripped prod build
testIds.props(sid('x'));     // { 'data-testid': 'x' } or frozen {}
testIds.value(sid('x'));     // 'x' or undefined
testIds.selector(sid('x'));  // '[data-testid="x"]'  (never stripped)
```

---

## Production stripping

Test IDs are a development-time concern. This module removes `data-testid`
attributes from production builds automatically — no manual cleanup, and
crucially, no reliance on React attribute-stripping transforms.

### How the decision is made

The strip decision is a single module constant, resolved once at import time and
written as literal `process.env` references so that bundlers (webpack
DefinePlugin, Vite `define`, esbuild `--define`) replace them at build time and
eliminate the dead branch entirely.

| `NODE_ENV` | `PE_TESTIDS` | Result |
| --- | --- | --- |
| anything but `production` | unset | **emit** (ids present in dev/test) |
| `production` | unset | **strip** |
| `production` | `on` | **emit** (prod build *with* ids, for an e2e lane) |
| non-production | `off` | **strip** (force strip in dev) |

```bash
# Production build (ids stripped):
NODE_ENV=production npm run build

# Production build WITH ids (validate the shipped artifact in an e2e lane):
PE_TESTIDS=on NODE_ENV=production npm run build
```

The default is **emit**: only an explicit production signal disables. The
`PE_TESTIDS` override works in *both* directions, independently of `NODE_ENV`.

### Why standard transforms cannot strip the spread form

`compiler.reactRemoveProperties` and `babel-plugin-react-remove-properties`
match `JSXAttribute` by name. A `JSXSpreadAttribute` has no name, so the literal
attribute is removed but the spread survives — silently shipping IDs to
production:

```tsx
// The literal data-testid is removed, but the spread survives:
<div data-testid="literal" {...testIdProps(ids.foo)}>x</div>
```

This module strips *inside* `testIdProps()`. When stripping is on,
`testIdProps()` returns a frozen empty object, so spreading is a no-op and the
attribute never reaches the DOM. A single frozen instance is shared by every
stripped stamp, so stripping allocates nothing per render and cannot be mutated
by a caller.

### Emission helpers

Two binding styles are supported:

```typescript
// Spread form (React, Preact, Solid, Svelte, Vue v-bind):
<button {...testIdProps(sid('submit'))}>Submit</button>
// Dev:  <button data-testid="submit">Submit</button>
// Prod: <button>Submit</button>

// Bound form (Angular, Vue :attr):
// Angular: <div [attr.data-testid]="testIdValue(sid('my-id'))"></div>
// Vue:     <div :data-testid="testIdValue(sid('my-id'))"></div>
// Dev:  data-testid="my-id"
// Prod: attribute omitted (testIdValue returns undefined)
```

Both helpers accept an optional attribute name to match a custom Playwright
`use.testIdAttribute` config:

```tsx
<div {...testIdProps(sid('my-button'), 'data-pw')} />
```

### Verifying stripping

**Mode assertion** — cheap, runs in any unit lane:

```typescript
import { testIds } from '@playwright-elements/testids';

it('emits ids in dev and test', () => {
  expect(testIds.enabled).toBe(true);
  expect(testIds.props(sid('submit'))).toEqual({ 'data-testid': 'submit' });
});
```

**Artifact assertion** — reads the built output:

```bash
# Must find nothing:
NODE_ENV=production npm run build
grep -r 'data-testid' <build output dir> && echo "FAIL: ids in prod build" || echo "OK"

# Override must put them back:
PE_TESTIDS=on NODE_ENV=production npm run build
grep -rq 'data-testid' <build output dir> && echo "OK" || echo "FAIL"
```

---

## API reference

### Entry points

| Import path | Contents |
| --- | --- |
| `@playwright-elements/testids` | Everything (re-exports builder + strippable + selectors) |
| `@playwright-elements/testids/builder` | ID builders and emission helpers only |
| `@playwright-elements/testids/strippable` | `createStrippableAttribute`, `testIds`, `createTestIds`, `TEST_IDS_ENABLED`, `quote` |
| `@playwright-elements/testids/selectors` | Zero-dependency string selector builders |
| `@playwright-elements/testids/registry` | `defineTestIdScope` scope markers (browser-safe) |
| `@playwright-elements/testids/vite` | `testIdsPlugin` — strict production stripping (Node-only; not loaded by browser entries) |

### ID builders

#### `sid<K extends string = string>(...parts: Array<string | number>): TestId<K>`

Builds a static ID from one or more kebab-case parts, joined with `-`. Empty and
nullish parts are filtered; the first part must be a non-empty string.

```typescript
sid('submit-button');              // 'submit-button'
sid('user', 'profile', 'link');    // 'user-profile-link'
const header: TestId<'header'> = sid('header-title');
```

#### `ns<K extends string>(): (part: string | number) => TestId<K>`

Creates a namespaced helper that fixes the `Kind` for every ID it builds — a
convenience for grouping IDs by feature.

```typescript
const loginId = ns<'login'>();
loginId('username-input'); // TestId<'login'>
loginId('password-input'); // TestId<'login'>
```

#### `factory<K extends string = string>(prefix: string, opts?: { aliasPrefixes?: ReadonlyArray<string> }): IdFactory<K>`

Creates a factory that prefixes every generated ID with `prefix-`. The factory
exposes `.prefix` and the optional `.aliasPrefixes` used by collision checks.

```typescript
const button = factory<'button'>('btn');
button('submit'); // 'btn-submit'
button('cancel'); // 'btn-cancel'
button.prefix;    // 'btn'

// Typed factory:
const ruleAction = factory<'rules.rowAction'>('rule-action');
ruleAction('edit'); // 'rule-action-edit' as TestId<'rules.rowAction'>
```

`aliasPrefixes` declares other prefixes that intentionally collide, so
`assertNoPrefixCollisions` allows them:

```typescript
const rowNudge = factory('nudge-button', { aliasPrefixes: ['nudge-button'] });
const catNudge = factory('nudge-button', { aliasPrefixes: ['nudge-button'] });
```

#### `bareFactory<K extends string = string>(): IdFactory<K>`

Creates a factory whose entire ID is the key (no prefix, empty `.prefix`). Use
it for entity-based IDs such as database IDs. It is incompatible with
`testIdPrefixSelector`, which requires a non-empty prefix — use `factory()`
instead if you need prefix-based selectors. Unlike `factory()`, `bareFactory()`
accepts falsy-but-valid keys like `0`.

```typescript
const ruleRow = bareFactory<'rules.row'>();
<div {...testIdProps(ruleRow(ruleId))} />
// data-testid="123" when ruleId is 123
ruleRow.prefix; // ''
```

#### `unsafeId(raw: string): TestId`

Adopts an arbitrary string as a `TestId` without type safety. This is an escape
hatch for third-party IDs or IDs read from fixtures that cannot be statically
typed. Use sparingly — prefer `sid()` or `factory()`.

```typescript
const thirdPartyId = unsafeId('external-component-id');
testIdSelector(thirdPartyId); // '[data-testid="external-component-id"]'
```

#### `isIdFactory(v: unknown): v is IdFactory`

Type guard used by consistency checks. Returns `true` when `v` is a function
with a string `.prefix`.

#### `assertNoPrefixCollisions(ids: Record<string, unknown>): void`

Walks an ID registry (nested arbitrarily deep) and throws if any factory prefix
is a prefix of another registered ID, unless declared as an alias. The check
uses `prefix + '-'` to match real selector behavior, so `factory('idx-consent')`
does *not* collide with the static ID `idx-consents` (the latter does not start
with `idx-consent-`), while `factory('btn')` *does* collide with `btn-submit`.

```typescript
const ids = {
  consent: {
    button: factory<'consent.button'>('idx-consent'),
    // This WOULD collide (starts with 'idx-consent-'):
    // container: sid<'consent.container'>('idx-consent-submit'),
  },
} as const;

assertNoPrefixCollisions(ids); // throws on collision
```

### Declarative declarations (v1.1.0)

#### `defineTestId(path, options?)`

Declares a test ID next to the component — a typed runtime value and a
statically analyzable declaration for `generate-registry` in one.

```typescript
const retryId = defineTestId('weather.retry', { type: 'factory' }); // IdFactory<'weather.retry'>
const locationId = defineTestId('weather.locationName');            // TestId<'weather.locationName'>
// value: 'weather-location-name' (deterministic kebab-case of the path)
```

Overloads: `options.type` `'static'` (default, + optional `value`) returns
`TestId<K>`; `'factory'` (+ optional `prefix`) returns `IdFactory<K>`;
`'bare'` returns an empty-prefix `IdFactory<K>`. `K` defaults to the path;
`kind` overrides it; `kindMode: 'generic'` keeps `TestId<string>` (mutually
exclusive with `kind`). Also supported: `sharedKind`, `aliases`, `keySamples`,
`keyCodec`, `note`. Options accept only static literals (`as const`/`satisfies`
and parens are unwrapped). Full grammar and diagnostics: `AGENTS.md` §2.

#### `testIdPathToValue(path: string): string`

The single shared kebab-case normalization used by both `defineTestId` at
runtime and the generator at build time:
`weather.locationName` → `weather-location-name`,
`marketWatchlist.row` → `market-watchlist-row`,
`HTTPRequest.x` → `http-request-x`.

### Emission helpers

#### `testIdProps<K extends string>(id: TestId<K>, attr?: string): Record<string, string>`

Returns props to spread onto a JSX element. Honours the strip flag: returns a
frozen empty object when stripping is on. `attr` defaults to `'data-testid'`.

```tsx
<button {...testIdProps(sid('my-button'))}>Click me</button>
<div {...testIdProps(sid('my-button'), 'data-pw')} />
```

#### `testIdValue<K extends string>(id: TestId<K>): string | undefined`

Returns the ID string for bound-attribute binding styles (Angular `[attr...]`,
Vue `:attr`). Returns `undefined` when stripping is on, so the framework omits
the attribute entirely.

```html
<!-- Angular -->
<div [attr.data-testid]="testIdValue(sid('my-id'))"></div>
<!-- Vue -->
<div :data-testid="testIdValue(sid('my-id'))"></div>
```

### Strippable attributes

#### `createStrippableAttribute<Name extends string = string>(attribute: string, options?: { enabled?: boolean }): StrippableAttribute<Name>`

The universal primitive behind `data-testid` stripping. Returns a handler for
one HTML attribute with the following surface:

| Member | Description |
| --- | --- |
| `attribute: string` | The attribute name, e.g. `'data-testid'` |
| `enabled: boolean` | The active mode (assertable in tests) |
| `props(id)` | `{ [attr]: id }` when enabled, frozen `{}` when stripped |
| `value(id)` | `id` when enabled, `undefined` when stripped |
| `selector(id)` | `[attr="id"]` — **never strips** |
| `prefixSelector(factory)` | `[attr^="prefix-"]`; throws on empty prefix |
| `containsSelector(fragment)` | `[attr*="fragment"]` |
| `endsWithSelector(suffix)` | `[attr$="suffix"]` |
| `anySelector()` | `[attr]` — matches any value |

`options.enabled` overrides the global flag: `true` for an attribute that must
never be stripped (e.g. read by production CSS), `false` for always-strip, omit
to follow the global `TEST_IDS_ENABLED`.

```typescript
import { createStrippableAttribute, sid } from '@playwright-elements/testids';

// Canonical instance for data-testid (follows the global flag):
const testIds = createStrippableAttribute('data-testid');

// Never strip (read by production CSS):
const sectionKind = createStrippableAttribute('data-section-kind', { enabled: true });
sectionKind.props(sid('hero')); // { 'data-section-kind': 'hero' } — always emitted

// Custom attribute that follows the global flag:
const qaIds = createStrippableAttribute('data-qa');
qaIds.props(sid('submit')); // { 'data-qa': 'submit' } or {}
```

#### `testIds: StrippableAttribute<string>`

The canonical strippable attribute for `data-testid`. This is the instance the
top-level `testIdSelector` helpers read from.

#### `createTestIds(options: { attribute: string; enabled?: boolean }): StrippableAttribute`

Factory for a configurable attribute name without global mutable state. Each
call produces an isolated instance with no order-of-import hazard.

```typescript
const myIds = createTestIds({ attribute: 'data-pw' });
myIds.props(sid('submit'));    // { 'data-pw': 'submit' } or {}
myIds.selector(sid('submit')); // '[data-pw="submit"]'
myIds.value(sid('submit'));    // 'submit' or undefined
```

#### `TEST_IDS_ENABLED: boolean`

The resolved strip flag, exposed so consumers can assert on it.

#### `quote(value: string): string`

Quotes a value for a CSS attribute selector, escaping backslashes, double-quotes
and control characters (U+0001–U+001F, U+007F as `\XX ` hex escapes), then
wrapping in double quotes. Useful when building custom selectors. Throws on
U+0000: it has no CSS spelling (`\00` decodes to U+FFFD), so no selector can
express it and the value is rejected explicitly instead of matching the wrong
element.

### Selectors

These functions return CSS attribute selector **strings**. They have no
Playwright dependency and never strip — the ID value is identical in every mode,
which is what lets a unit test, a runtime query, and an e2e spec share one
selector builder. Each accepts an optional `attr` to target a custom attribute.

#### `testIdSelector(id: TestId | string, attr?: string): string`

Exact match.

```typescript
testIdSelector(sid('submit-button')); // '[data-testid="submit-button"]'
testIdSelector('submit', 'data-pw');  // '[data-pw="submit"]'
```

#### `testIdPrefixSelector(factory: IdFactory, attr?: string): string`

Matches any ID produced by a factory. Uses `prefix + '-'` so `factory('btn')`
matches `btn-submit` but not a static ID `btntest`. Throws if the factory has an
empty prefix (i.e. was created with `bareFactory`).

```typescript
const btn = factory('btn');
testIdPrefixSelector(btn); // '[data-testid^="btn-"]'
```

#### `testIdContainsSelector(fragment: string, attr?: string): string`

Matches any ID containing a substring.

```typescript
testIdContainsSelector('user'); // '[data-testid*="user"]'
```

#### `testIdEndsWithSelector(suffix: string, attr?: string): string`

Matches any ID ending with a suffix.

```typescript
testIdEndsWithSelector('-button'); // '[data-testid$="-button"]'
```

### Registry scopes (`/registry`)

#### `defineTestIdScope(input): TestIdScope`

Declares a parent → target scope; `generate-registry` emits a typed
`selectorScopes.<name>({ parentKey?, targetKey? })` returning
`{ parent, target }` CSS selector strings.

```typescript
import { defineTestIdScope } from '@playwright-elements/testids/registry';

export const weatherHeroLocation = defineTestIdScope({
  name: 'weatherHeroLocation',
  parent: 'weather.hero',
  target: 'weather.locationName',
  // parentMode / mode: 'exact' (default) | 'family' (family requires a factory)
});
```

#### `isTestIdScope(v): v is TestIdScope`

Type guard for scope markers.

### Vite plugin (`/vite`, node-only)

#### `testIdsPlugin(options?: { strip?: 'strict'; attribute?: string; verify?: 'artifacts' | 'off' }): Plugin`

Strict production stripping at the AST level (see
[Strict production builds (Vite)](#strict-production-builds-vite)):

```typescript
import { testIdsPlugin } from '@playwright-elements/testids/vite';
plugins: [testIdsPlugin({ strip: 'strict' }), react()],
```

---

## Framework integration

The emission helpers are framework-agnostic — they only produce objects/values,
so they work anywhere attributes are bound.

A property read such as `ids.form.submit` is computed before the element.
Strict stripping deletes a stamp together with its argument, so it accepts only
a value it can prove free of side effects and reports `SIDE_EFFECT` when the
read is written inline in the spread.

```typescript
const submitId = ids.form.submit;
```

**React / Preact / Solid (spread):**

```tsx
<button {...testIdProps(submitId)}>Submit</button>
```

**Svelte / Vue `v-bind` (spread):**

```svelte
<button {...testIdProps(submitId)}>Submit</button>
```

**Vue `:attr` (bound):**

```html
<div :data-testid="testIdValue(ids.form.username)"></div>
```

**Angular (bound):**

```html
<div [attr.data-testid]="testIdValue(ids.form.username)"></div>
```

**Custom attribute** (matches Playwright's `use.testIdAttribute: 'data-pw'`):

```tsx
<button {...testIdProps(submitId, 'data-pw')}>Submit</button>
```

The strict plugin checks the attribute name against its own option, so pass the
same name there: `testIdsPlugin({ strip: 'strict', attribute: 'data-pw' })`.
A stamp with a different attribute fails the build with `UNSAFE_STAMP`.

---

## Complete example

### 1. Define your IDs in one registry

```typescript
// testIds.ts
import { factory, sid, assertNoPrefixCollisions } from '@playwright-elements/testids';

export const ids = {
  nav: {
    logo: sid<'nav.logo'>('nav-logo'),
    menuButton: sid<'nav.menuButton'>('nav-menu-button'),
    item: factory<'nav.item'>('nav-item'),
  },
  form: {
    input: factory<'form.input'>('form-input'),
    button: factory<'form.button'>('form-button'),
    error: sid<'form.error'>('form-error-message'),
  },
  table: {
    row: factory<'table.row'>('table-row'),
    cell: factory<'table.cell'>('table-cell'),
    header: sid<'table.header'>('table-header'),
  },
} as const;

assertNoPrefixCollisions(ids);
```

### 2. Use in components

```tsx
// MyComponent.tsx
import { testIdProps } from '@playwright-elements/testids';
import { ids } from './testIds';

// Property reads and factory calls are computed before the element, so strict
// stripping can delete them together with the stamp.
const logoId = ids.nav.logo;
const menuButtonId = ids.nav.menuButton;

function Navigation() {
  const dashboardId = ids.nav.item('/dashboard');
  const settingsId = ids.nav.item('/settings');
  return (
    <nav {...testIdProps(logoId)}>
      <button {...testIdProps(menuButtonId)}>Menu</button>
      <a {...testIdProps(dashboardId)}>Dashboard</a>
      <a {...testIdProps(settingsId)}>Settings</a>
    </nav>
  );
}

function FormField({ name }: { name: string }) {
  const inputId = ids.form.input(name);
  return (
    <div>
      <label htmlFor={name}>{name}</label>
      <input id={name} {...testIdProps(inputId)} />
    </div>
  );
}
```

### 3. Query in tests (no Playwright required)

```typescript
// form.spec.ts (vitest + jsdom)
import { testIdSelector, testIdPrefixSelector } from '@playwright-elements/testids';
import { ids } from './testIds';

test('form stamps ids', () => {
  const stamp = (p: Record<string, string>) =>
    Object.entries(p).map(([k, v]) => `${k}="${v}"`).join(' ');

  document.body.innerHTML = `
    <form>
      <input ${stamp(testIdProps(ids.form.input('email')))} />
      <button ${stamp(testIdProps(ids.form.button('submit')))}>Submit</button>
    </form>`;

  const input = document.querySelector(testIdSelector(ids.form.input('email')));
  expect(input).not.toBeNull();

  const allInputs = document.querySelectorAll(testIdPrefixSelector(ids.form.input));
  expect(allInputs.length).toBeGreaterThan(0);
});
```

### 4. Query in Playwright e2e

The same selector strings work directly with Playwright's `page.locator()`:

```typescript
// e2e/navigation.spec.ts
import { testIdSelector, testIdPrefixSelector } from '@playwright-elements/testids';
import { ids } from './testIds';

test('navigation works', async ({ page }) => {
  await page.goto('/');
  await page.locator(testIdSelector(ids.nav.menuButton)).click();
  const items = page.locator(testIdPrefixSelector(ids.nav.item));
  await expect(items).toHaveCount(2);
  await page.locator(testIdSelector(ids.nav.item('/dashboard'))).click();
  await expect(page).toHaveURL('/dashboard');
});
```

For the higher-level, Playwright-bound selectors (`$byTestId`,
`$byTestIdPrefix`, ...) that return `WebElement` instances, install the full
[`playwright-elements`](https://www.npmjs.com/package/playwright-elements)
package — see [Relationship to `playwright-elements`](#relationship-to-playwright-elements).

---

## Best practices

1. **Centralize ID definitions.** Keep all IDs in a single module
   (`testIds.ts` or a `testIds/` directory). One source of truth is the whole
   point.
2. **Provide explicit type parameters** when you want category grouping and
   autocompletion. Omit `Kind` when you don't — it defaults to `string`.
   ```typescript
   const button = sid<'main.button'>('main-button'); // typed
   const simple = sid('main-button');                // TestId<string>
   ```
3. **Organize by feature** in your registry:
   ```typescript
   export const ids = {
     auth: { loginButton: sid<'auth.loginButton'>('login-button') },
     dashboard: { /* ... */ },
   } as const;
   ```
4. **Use factories for dynamic IDs** (list items, table rows):
   ```typescript
   const listItem = factory<'list.item'>('list-item');
   // component: <li {...testIdProps(listItem(item.id))} />
   // test:      testIdPrefixSelector(listItem)
   ```
5. **Never write `data-testid` string literals** in components or tests. Always
   go through the registry.
6. **Call `assertNoPrefixCollisions(ids)` at module load time** to catch prefix
   overlaps before they reach CI.
7. **Verify stripping in CI** with an artifact assertion grep against the build
   output (see [Verifying stripping](#verifying-stripping)).

## Migration from string-based IDs

### Before

```tsx
// Component
<button data-testid="submit-button">Submit</button>

// Test
const button = page.getByTestId('submit-button');
```

### After

```typescript
// testIds.ts
import { sid } from '@playwright-elements/testids';

export const ids = {
  buttons: {
    submit: sid<'buttons.submit'>('submit-button'),
  },
} as const;
```

```tsx
// Component
import { testIdProps } from '@playwright-elements/testids';
import { ids } from './testIds';

const submitButtonId = ids.buttons.submit;

<button {...testIdProps(submitButtonId)}>Submit</button>
```

```typescript
// Test
import { testIdSelector } from '@playwright-elements/testids';
import { ids } from './testIds';

page.locator(testIdSelector(ids.buttons.submit));
```

## TypeScript configuration

For optimal type checking with branded types, ensure your `tsconfig.json` has:

```json
{
  "compilerOptions": {
    "strict": true,
    "exactOptionalPropertyTypes": true
  }
}
```

## Relationship to `playwright-elements`

`@playwright-elements/testids` is the zero-dependency core of the test ID system
in [`playwright-elements`](https://github.com/DanteUkraine/playwright-elements).
Two ways to consume it:

| Option | Install | Imports | What you get |
| --- | --- | --- | --- |
| **Standalone package** (recommended for app code and unit tests) | `npm i @playwright-elements/testids` | `from '@playwright-elements/testids'` | Zero runtime dependencies — no Playwright, no lodash in `node_modules` |
| **Subpath re-export** (backward compatible) | `npm i playwright-elements` | `from 'playwright-elements/testids'` | Zero *import-time* dependencies, but installs the full package |

The `playwright-elements/testids` subpath re-exports this package, so existing
imports do not need to change.

The standalone package provides **string selector builders**
(`testIdSelector`, `testIdPrefixSelector`, ...) that return CSS strings and
work with `page.locator()`. The Playwright-bound selectors that return
`WebElement` instances — `$byTestId`, `$byTestIdPrefix`, `$byTestIdContaining`,
`$byTestIdEndingWith` — live in the full `playwright-elements` package, which
also adds component hierarchies, page objects, and fixtures.

Full project documentation: <https://danteukraine.github.io/playwright-elements>

## License

[MIT](./LICENSE) — Oleksandr Solomin
