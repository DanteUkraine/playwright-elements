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
- [Macro mode: the JSX stamp is the single source of a test ID](#macro-mode-the-jsx-stamp-is-the-single-source-of-a-test-id)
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
  - [Macro stamp codec (`/stamp`, browser-safe)](#macro-stamp-codec-stamp-browser-safe)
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
| **Emit** an attribute | Stamp `data-testid` onto the DOM (or not) | `testIdProps`, `testIdValue`, `createStrippableAttribute`, `omitTestIdAttribute` |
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

- **Macro mode (JSX stamps)** — `{...testIdProps("watchlist.row", rowId)}` is the
  single source of a test ID: no imports in components, a typed registry from
  `generate-registry --macro`, the attribute injected in dev/E2E and stripped
  from production at the AST level. See
  [Macro mode](#macro-mode-the-jsx-stamp-is-the-single-source-of-a-test-id).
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

## Macro mode: the JSX stamp is the single source of a test ID

Macro mode (the headline of the 1.1.0 release candidates) makes one JSX
spread the ONLY declaration of a test ID. Components carry no test-ID imports
at all:

```tsx
// Static stamp — one element, one exact ID:
<section {...testIdProps("watchlist.root")} />

// Dynamic stamp — one declaration, many rendered instances, keyed:
function WatchlistRow({ rowId, title }: { rowId: string; title: string }) {
  return <li {...testIdProps("watchlist.row", rowId)}>{title}</li>;
}
```

`testIdProps` is a RESERVED MACRO name. The product enables it exactly once in
the build configuration, and declares it once for the editor and `tsc`:

```ts
// vite.config.ts
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { testIdsPlugin } from '@playwright-elements/testids/vite';

export default defineConfig({
  plugins: [testIdsPlugin({ macro: true }), react()],
});
```

```ts
// src/vite-env.d.ts — one ambient declaration for the whole project:
/// <reference types="@playwright-elements/testids/macro" />
```

(or `"types": ["@playwright-elements/testids/macro"]` in tsconfig). The
`.d.ts` gives the editor and `tsc` the signature; the build plugin provides the
runtime in dev, the E2E build and the production build. No global browser
function is installed. `tsc` alone proves types but NOT that the plugin is
installed — verify the real build entry point in CI (see below).

### Stamp rules

- Supported position: a direct JSX spread on a DOM element, at most ONE stamp
  per element. Transparent parentheses around the call are allowed:
  `{...(testIdProps("a.b"))}`.
- If the element has ordinary spreads, the stamp must be the LAST spread, so
  their values cannot overwrite the attribute in E2E:
  `<ul {...rest} {...testIdProps("watchlist.list", listId)}>`.
- Rejected with a `file:line:col` diagnostic (in E2E and production alike):
  aliases (`const p = testIdProps`), binding/shadowing the reserved name,
  passing the stamp to a custom component, calls in any other position,
  several stamps on one element, a stamp followed by another spread, and an
  explicit `data-testid` in JSX (the diagnostic tells you to use the stamp).
  Ordinary props, other spreads and other `data-*` attributes are untouched.
- First argument: a string literal with the semantic path. Each segment starts
  with a lowercase ASCII letter and continues with ASCII letters/digits;
  segments are dot-separated. Empty segments, unsafe names (`constructor`,
  `prototype`, `__proto__`) and leaf/branch conflicts (`watchlist` vs
  `watchlist.row`) are rejected. File name, line number and scan order never
  influence the ID. A call without arguments is rejected.
- Optional second argument: the instance key. In the source TSX it must be a
  simple identifier that resolves — through the type checker, not just the AST
  shape — to a `string`-typed parameter of the current function or a local
  `const` initialized before the stamp. `any`, potentially uninitialized
  values, property reads (`row.id`), calls, template strings, assignments,
  conditionals and wrappers are rejected. Key computation that product code
  needs stays ordinary component code; the transformer neither moves nor
  substitutes it.
  - `const` covers `const { id } = row` (a destructured name is the same local
    binding) and the type may be a branded string
    (`string & { readonly __rowId: unique symbol }`): both pass `tsc` and both
    are accepted. `any`, `unknown`, `number` and `string | undefined` still fail
    with `MACRO_KEY_TYPE`.
  - The key must be initialized **when the stamp runs**, not merely declared
    earlier in the text. Control flow decides, not position: a default parameter
    may read only the parameters declared BEFORE it
    (`function App(view = <div {...testIdProps("a.b", rowId)} />, rowId = "AAPL")`
    is `MACRO_KEY_BINDING`, exactly the shape `tsc` reports as TS2373), a stamp
    inside the initializer of its own `const` reads a dead binding, and a `const`
    in another `switch` branch (or another `if` block) is never initialized on
    the path that reaches the stamp — `MACRO_KEY_BINDING` again, the shape `tsc`
    reports as TS2454 and the browser throws on at render time.
  - A `for (const rowId of keys)` loop binding is initialized by its own
    iteration, so a stamp in that loop's BODY accepts it (and only there). The
    right-hand side of `of`/`in` is evaluated BEFORE the first binding exists, so
    a stamp there is `MACRO_KEY_BINDING` even though it sits inside the loop
    node. A template-literal key type (`` type RowId = `bk-${string}` ``) is a
    string.
  - A passed key never degrades to the static value: `ids.watchlist.row(undefined)`,
    `stampId("watchlist.row", undefined)` and `stampProps(...)` throw. Empty,
    whitespace-only, wrong-typed and U+0000 keys throw in every lane — U+0000
    has no CSS spelling (`\00` decodes to U+FFFD), so no selector could ever
    address the value the stamp would write.

### The typed registry for tests

```bash
npx generate-registry --macro     # scans the TSX files of the tsconfig project
npx generate-registry check --macro  # CI gate: exit 1 when missing/stale, never writes
```

From the TSX above the generated `registry.generated.ts` exports:

```ts
ids.watchlist.root               // TestId<"watchlist.root">  = "pe1.watchlist.root"
ids.watchlist.row("AAPL")        // TestId<"watchlist.row">   = "pe1.watchlist.row@4:AAPL"
selectors.watchlist.root         // '[data-testid="pe1.watchlist.root"]'
selectors.watchlist.row.exact("AAPL")  // matches exactly the value the stamp set
selectors.watchlist.row.family()       // matches only this path's family
```

In a Playwright test:

```ts
import { ids, selectors } from './testIds/registry.generated';

await page.locator(selectors.watchlist.root).click();
await expect(page.locator(selectors.watchlist.row.exact('AAPL'))).toHaveText('Apple');
const rowId: TestId<'watchlist.row'> = ids.watchlist.row('AAPL'); // branded
```

The brand keeps plain strings and other kinds out of `TestId<'watchlist.row'>`,
and the factory signature `(key: string)` rejects numeric keys at compile time.
Generation is deterministic (re-running does not rewrite the file unless the
stamps changed); `check` never writes. Adding, renaming and removing a stamp is
reflected in the registry; moving a component keeps its ID.

### Value format (documented, version `pe1`)

One format, one shared codec (`@playwright-elements/testids/stamp`) used by the
E2E transform, the registry factories and the selectors:

- static: `pe1.<path>` — e.g. `pe1.watchlist.root`
- dynamic: `pe1.<path>@<len>:<key>` — `<len>` is the key length in UTF-16 code
  units, e.g. `pe1.watchlist.row@4:AAPL`

The path grammar never contains `@` or `:`, so static and dynamic values are
distinguishable, and the length prefix makes ANY two distinct (path, key) pairs
distinct — separators, quotes, spaces and Unicode in keys included. No random
suffixes, render indices or code positions are part of the format.
`selectors.<path>` matches exactly one static ID; `.exact(key)` matches the value
the stamp set; `.family()` matches `[data-testid="pe1.<path>"],
[data-testid^="pe1.<path>@"]` — only this path's family, never a similar path.

### Uniqueness

- Static: one semantic path may be declared in exactly ONE place in the whole
  project (even in mutually exclusive branches). A duplicate stops generation
  and the build and reports BOTH locations.
- Rendered: one stamp may render many times; the product gives each instance a
  stable unique key (include the list identity when two lists can hold the same
  value, e.g. `tech/AAPL` vs `meme/AAPL`). Call the DOM check from E2E:

```ts
import { findDuplicateStampValues } from '@playwright-elements/testids/stamp';

const values = await page.$$eval('[data-testid]', (elements) =>
  elements.map((element) => element.getAttribute('data-testid') ?? ''));
expect(findDuplicateStampValues(values)).toEqual([]); // names path, key and count
```

`assertNoDuplicateStamps(document)` / `findDuplicateStamps(root?)` do the same
read **inside the page** — call them from application code or an injected
script. They cannot be passed to `page.evaluate` from a test file: Playwright
serializes the callback into the browser, where the imported helper does not
exist (`ReferenceError`), which is why the snippet above reads the values with a
self-contained callback and asserts in Node.

The checks detect a repeated static stamp and a repeated (path, key) pair within
the checked root. Limits: they read the given root (default `document`) with one
`querySelectorAll` — they do NOT pierce shadow DOM or iframes; pass each shadow
root / iframe document explicitly. The static check guarantees path uniqueness
in code; the DOM check covers the instances actually rendered.

### Build lanes and diagnostics

- dev (`vite dev`) and the E2E lane: a valid stamp adds `data-testid` via the
  shared runtime. E2E lane = `vite build` with `PE_TESTIDS=on`.
- production (`vite build`): the valid stamp spread is removed at the AST level
  BEFORE JSX lowering; the evaluation order of the remaining props, JSX children
  and component code is preserved. The plugin removes nothing else: no variable
  declarations, no arbitrary imports, no React keys, no ARIA or custom props.
- `PE_TESTIDS=off` strips even in dev; `PE_TESTIDS=on` keeps attributes even in
  a production build; otherwise production strips and dev/E2E keep.
- An invalid stamp form fails the build with `file:line:col` in BOTH lanes; a
  module the analysis could not read never gets a silent pass
  (`UNANALYZED_MODULE`, `MACRO_ANALYSIS`).
- Production artifacts carry no test attributes, no residual macro calls, no
  generated registry and no test runtime; when the build publishes sourcemaps
  they are sanitized separately (`sourcesContent` nulled, `names` cleared), so
  ID names stay out of every public artifact. Residue is decided on the AST: a
  surviving `testIdProps(...)` **call** fails the build, while text that merely
  spells `testIdProps(example)` (a visible label) or a `?raw` copy of a source
  file is data and passes.
- Production does not depend on the registry or the test runtime. A production
  module that imports the generated registry — relative, aliased, any form —
  fails with `MACRO_REGISTRY_IMPORT`, and one that imports the package root, the
  stamp runtime or the builders fails with `MACRO_RUNTIME_IMPORT`: the registry
  ships the codec and the path table, and a CJS package entry ships the whole
  runtime. The only package runtime a production module may import is
  `@playwright-elements/testids/strippable` (the strip helper) or `/selectors`.
  Set `registry` on the plugin when the CLI writes the registry elsewhere
  (default `src/testIds/registry.generated.ts`); that file is excluded from the
  legacy scan and is the path the import audit matches.
  The audit follows the RESOLUTION, not the spelling: a `resolve.alias` entry —
  keyed by string or by RegExp (`{ find: /^@runtime$/, replacement:
  '@playwright-elements/testids/stamp' }`) — and an alias pointing into the
  installed package are refused, and the diagnostic names the alias and its
  target. The finished module graph is audited too, so a specifier the source
  never spells (`virtual:stamp-runtime`, resolved to the package by another
  plugin's `resolveId`) is refused as well, with the importing module and the
  specifier that resolved there. A module belongs to the package by its
  manifest NAME, not its folder: a second copy installed from the same tarball
  under another alias (`npm install pe-copy@file:…tgz`,
  `import { stampId } from 'pe-copy/stamp'`) is the same runtime, and the
  diagnostic names that copy.
- A stamp in a file that no referenced tsconfig includes is
  `MACRO_OUT_OF_PROJECT` in BOTH lanes: the registry is generated from the
  project, so the build refuses to invent an ID the registry cannot contain.
  Add the file to the tsconfig `include` (or move the stamp) — with the
  coordinates of the stamp.
- Legacy `defineTestId` / `defineTestIdScope` declarations anywhere the project
  scans fail BOTH lanes with `LEGACY_DECLARATION`, the CLI's verdict — the
  transformer no longer disagrees with the generator about the macro contract.
- `vite dev` re-judges the project against the CURRENT text on every module
  update: a duplicate added after startup fails the next request with
  `DUPLICATE_PATH` and removing it clears the failure without a restart. After
  two files are saved at once the verdict is the current set in EITHER request
  order - the module that takes a path another file just released answers 200
  even when it is asked first.
- Every other spread on a DOM element is held to the strict lane's rule, because
  in production the stamp is gone and the spread is the only thing left that
  could write the attribute: a spread the analysis can read must not name the
  attribute in any case spelling (`RAW_ATTRIBUTE`), a key computed at runtime
  (`{ [["data", "testid"].join("-")]: "marker" }`) cannot be excluded at all
  (`RAW_ATTRIBUTE`), and any other spread there is `UNSAFE_SPREAD`. The literal a
  spread starts as is not the evidence: a write into that object after its
  declaration - directly, through an alias, `delete`, `Object.assign` or a
  `Reflect` mutator whose key the analysis cannot read - is judged at the level
  of the key (`RAW_ATTRIBUTE` when it names the attribute, `UNSAFE_SPREAD` when
  the key cannot be read), and so is a `let` key that was reassigned. A CALL
  that receives the object is judged by the callee's own parameter summary when
  the callee is a function this program declares: a helper that only reads the
  object, or writes a key it spells, keeps the spread provable, and one that
  writes a key it cannot read (`function decorate(o, name) { o[name] = … }`) or
  hands the object on does not. Every POSITION counts (`decorate(props, props,
  key)` writes the second argument), and so does every way the object travels: a
  tuple spread keeps its indices (`const args = [props, key] as const;
  decorate(...args)`) AND the WIDTH it really delivers - what the literal and
  its writes put there, floored by the type's required slots and bounded by what
  the type allows. A type is a bound, never a fact: `const prefix: [number?] =
  []; decorate(...prefix, props)` delivers NOTHING, so `props` is parameter 0
  (the one that writes), while `[42]` shifts it onto the next parameter; a rest
  tail (`[...T[]]`) makes the width unknowable and every position open. A member
  written after the literal (`const args: [string, Record<string, string>?] =
  [key]; args[1] = props; decorate(...args)`) is a position, a spread the
  analysis cannot enumerate is refused, a container that stores the object is
  followed
  (`const holder = { props }; holder.props[key] = …` writes `props`), a second
  name bound to that container is the SAME container (`const alias = holder;
  alias.attrs = props; holder.attrs[key] = …` writes `props`) - an alias is not
  a copy, and that covers a binding introduced by ASSIGNMENT (`let alias;
  alias = holder`) and an alias of a MEMBER (`const alias = state.holder`), an
  object pattern's DEFAULT runs only when the member may be undefined
  (`const { attrs = props } = source` binds either value when `source` may lack
  `attrs`; a source that always carries it never binds `props`, and a member
  stored as `undefined` still does), an assignment pattern hands each target its
  member (`({ props: target } = { props })`), a getter hands over the value it
  returns, including one read through `this` (`{ attrs: props, get active() {
  return this.attrs } }` hands over the receiver's member), an object rest keeps
  the members the
  pattern does not pick and drops the ones it does (so `rest.dictionary[key] = …`
  after `const { props: extracted, ...rest } = holder` is ordinary data, while
  `rest.props[key] = …` is a write), an array rest drops its prefix and
  RENUMBERS (`const [first, ...tail] = [{ greeting: 'Before' }, props]` →
  `tail[0]` is `props`), and a method call on the object is judged through
  `this` inside the callee (`update() { Reflect.set(this, key, …) }`). A helper
  that writes a key it spells stays provable behind a truthiness guard
  (`if (obj) obj.title = …` reads the parameter, it does not hand it on, and
  `void obj` evaluates and drops it the same way) - the
  exemption belongs to the POSITION, not to the operator, so `const target =
  input || {}` is a handoff and a write through `target` is judged like a write
  through `input`.
  Bindings are matched by IDENTITY, not by name: a local `const props` in
  another function is a different object, so writing to it cannot refuse the
  spread, while a write to the same binding is still judged. Ordinary props and
  the order they are evaluated in are untouched. On a component an opaque spread
  stays legal prop forwarding.
- The verified form is `{...omitTestIdAttribute(rest)}` with EXACTLY one
  argument, and the adapter writes the lane's verdict into the call
  (`rest, void 0, true` in a stripping build, `false` in the E2E lane): the
  helper's runtime default reads `process.env`, which a browser bundle never
  has, so trusting the flag left the attribute in production. A call with an
  explicit attribute or strip argument is not rewritten, so it is refused as
  `UNSAFE_SPREAD` on a DOM element instead of being trusted, and so is an
  optional call (`omitTestIdAttribute?.(rest)`), which the adapter never pins to
  the lane. Its stripping copy carries the object's own enumerable properties,
  symbol keys and an own `__proto__` included, so `Object.hasOwn` answers the
  same in both lanes. Import the helper from
  `@playwright-elements/testids/strippable`.
- The generator and the transformer share one analyzer
  (`testIdProps` symbol + form), so they always agree on what a valid stamp is.
- Verified environments: Vite 8.4.1 + `@vitejs/plugin-react` 6.3.1 + React 19.3.1
  + TypeScript 6.0.3, Node 22/24, Chromium (Playwright). Peer ranges stay open
  (`vite >= 5`, `typescript >= 5`); other bundlers are not verified.
- Integration check: build the REAL entry point (`vite build` with your
  `vite.config.ts`) in CI. `tsc --noEmit` passes with the ambient types even
  when the plugin is missing — the page then fails at runtime with
  `testIdProps is not defined`. The fixture suite proves both sides.

### What stays for existing consumers (compatibility)

Everything published before the macro mode is unchanged: the legacy builder API
(`sid`, `ns`, `factory`, `bareFactory`, `unsafeId`, the imported
`testIdProps(id, attr?)` / `testIdValue(id)` helpers, `isIdFactory`,
`assertNoPrefixCollisions`, the `TestId` brand, `IdFactory`), the strippable
attribute helpers, the string selector builders, `defineTestId` /
`defineTestIdScope` declarations with the legacy (non-`--macro`) `generate` /
`check` / `migrate` / `discover` commands, and `testIdsPlugin({ strip:
'strict' })`. In macro mode the JSX stamp is the single declaration source: a
project that still has `defineTestId` declarations is refused with
`LEGACY_DECLARATION` — migrate them to stamps (see below).

### Migration from `defineTestId` to the JSX stamp

```tsx
// before (1.1.0-rc1 declarations):
import { defineTestId, testIdProps } from '@playwright-elements/testids';
const row = defineTestId('watchlist.row', { type: 'factory' });
<li {...testIdProps(row(rowId))}>{title}</li>

// after (macro mode): no import, the stamp declares the ID itself:
<li {...testIdProps('watchlist.row', rowId)}>{title}</li>
```

1. Add `testIdsPlugin({ macro: true })` and the `/// <reference
   types="@playwright-elements/testids/macro" />` declaration (once each).
2. Replace every `{...testIdProps(<id expression>)}` with
   `{...testIdProps("<path>"[, key])}` — the path from the `defineTestId`
   declaration becomes the first argument; a factory call's key becomes the
   second argument (compute it into a `const` first if it is not already a
   parameter/local const).
3. Delete the `defineTestId` declarations and the test-ID imports from
   components.
4. Switch the CLI to `generate-registry --macro` / `check --macro`; the
   generated registry now has the `ids` / `selectors` shape shown above
   (`ids.watchlist.row("AAPL")` instead of `ids.watchlist.row("AAPL")` via a
   legacy factory — the call shape in tests is the same).
5. `generate-registry migrate --from <file>` still converts a legacy
   handwritten registry file.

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
# macro mode rejects --attribute: the reserved stamp always writes data-testid
# (use the strict adapter for a custom attribute), and --no-selectors is honoured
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

The plugin transforms the AST before JSX lowering (`enforce: 'pre'`) and
removes, in build mode: supported `testIdProps` JSX spreads, `testIdValue`
attribute bindings, `defineTestId`/`defineTestIdScope` declarations, the
bindings removed stamps alone read, and the imports left unused by that.
`onClick`, `key`, `ref`, ARIA, other spreads and their order are preserved. The
helpers are recognized **by symbol** through the package's imports - a local
same-name function or a shadowed local `ids` proves nothing. Flag priority
matches the runtime emitter: `PE_TESTIDS=on` keeps attributes even in a
production build (E2E lane), `PE_TESTIDS=off` strips even in dev, otherwise
stripping applies to `vite build` only. The DOM-only mode (default, no
plugin — see *Production stripping* below) remains available for other
bundlers; a webpack/Babel adapter is a future addition.

### The narrow stamp contract

A stamp is `{...testIdProps(id)}` (plus the optional attribute name, which must
equal the configured `attribute`) or `attr={testIdValue(id)}`. The ID must be
one of:

- a primitive literal (`testIdProps('app-hero')`);
- a `defineTestId`/`defineTestIdScope` declaration, imported under any name;
- a member of the generated registry (`ids.card.shell`, `keys.items.row`) or of
  a hand-written registry proven to be plain builder data (see below);
- a factory call whose origin is one of the above: `retryId(key)`,
  `ids.app.retry(key)`, `defineTestId('a.b', { type: 'factory' })(key)`.

A registry read must be a fully static member path: `ids.app.root` is fine;
a computed segment, a call, a dynamic index or an opaque alias anywhere on the
path (`ids.app[pick()]`, `ids.app.retry(key())[0]`) is refused with
`SIDE_EFFECT` - the only call allowed is the factory call in the stamp's top
position (`ids.app.retry(key)`). The codec of a factory is resolved by the LEAF
segment (`ids.app.beta`), not by the first scheme in the namespace. A **key inside a factory call** must be a primitive literal or an
already-initialized local binding / parameter of a primitive type
(`string | number | boolean` or a literal union) - so
`const key = row.id; <button {...testIdProps(ids.app.retry(key))}>` is the
supported form: the key computation stays in the code and runs in **both**
modes, in the same branch and order, and only the stamp is removed in
production. Everything else inside the stamp - a property read
(`ids.app.retry(row.id)`), a call (`ids.app.retry(normalize(row.id))`), a
template, a conditional, an operator, a mutation, `new`, `await` - is refused
with `SIDE_EFFECT` and coordinates; compute the value into a `const` before the
element instead. TS wrappers that do not affect runtime (`as`, `satisfies`,
parens, `!`) are transparent.

Key *validity* is enforced wherever it can be proven, so both lanes behave the
same. A statically invalid literal key - `retryId('')`, `retryId('   ')`, a
codec call with the wrong arity or a wrongly typed segment - is refused with
`SIDE_EFFECT` before the stamp is removed. A `const`-bound literal key needs no
further proof. Any other dynamic key must be provably initialized before the
stamp reads it (a binding the enclosing call runs before its declaration is
refused - TDZ, also through a `const` alias of the call, `const launch =
render; launch()`; controls: declare before the call, or pass the key as a
parameter). The call is matched to the FUNCTION the checker resolves, not to
the name it is spelled with: `const holder = { run: render }; holder.run()`
(and `holder['run']()`, a member nested in another literal) is the closure and
is refused, while an independent method that happens to be called `render`
(`const holder = { render() { return 'safe' } }; holder.render()`) is a
different function and cannot refuse the build. The member is read AT THE CALL
(`holder.render = render` decides what `holder.render()` runs, and so does a
member reached through another container, `state.holder.run()`, or a bound copy,
`const run = holder.run.bind(holder)`), so the literal's arrow proves nothing
once it is overwritten. A `string`-typed key - a `string` still admits `''` and
whitespace - needs a **recognizable guard**: an `if` before the stamp whose test
checks emptiness whitespace-aware (`!key.trim()`, `key.trim() === ''`,
`key.trim().length === 0`) and whose branch throws or returns. The guard must
be UNCONDITIONAL (only blocks between the `if` and the stamp's container),
test the SAME SYMBOL the stamp reads (a shadowed binding or a different `let`
alias proves nothing - guards match by symbol, const-to-const chains only),
and the checked binding must be IMMUTABLE (`const`, or a parameter that is
never written - an assignment, `++`/`--`, a `delete`, a destructuring target
(`[key] = …`, `({ key } = …)`) and a `for (key of …)` head all count; a
reassigned parameter or `let` ships an unguarded value). The
guard is app code: it survives and runs in BOTH modes, so an invalid key throws
in production too instead of rendering. A `keyCodec` `number` segment must be
provably finite (`NaN`/`Infinity` are invalid): a literal is checked, a dynamic
value needs a NEGATED `Number.isFinite(x)` guard (`if (!Number.isFinite(x))
throw …`, or `Number.isFinite(x) === false`) in the same unconditional
position - a positive guard has the wrong polarity and lets NaN through, and
`Number` must resolve to the GLOBAL constructor (a local
`const Number = { isFinite: () => true }` is app data shaped like a guard, so
it proves nothing). The public factories keep their current
runtime behavior and the wire format of valid IDs is unchanged. For composite
keys (`keyCodec`) compute the key outside the JSX
(`const key = \`${symbol}-\${point.openTime}\``) and pass the binding; a
stamp-only registry import leaves the graph entirely, so the codec travels
only inside stamps.

A `defineTestId` / `defineTestIdScope` declaration is validated with the CLI
grammar before it is removed: an option that runs code at module evaluation
(`defineTestId('app.root', { note: note() })`) is refused with `SIDE_EFFECT` and
the declaration is KEPT, so its side effect runs in both modes; the options
are NORMALIZED first (computed keys with a static name, spreads of const-bound
objects, any option order - `type` is read before `keyCodec` is checked), then
the VALUES are validated (non-empty path/value/prefix, no trailing separator
in `prefix`, `type` one of `static`/`factory`/`bare`, `keyCodec` only with a
factory, scope fields non-empty) - a statically invalid value such as
`defineTestId('app.root', { value: '' })` is refused the same way (the CLI
`generate` exits 2; the strict build refuses independently).

### JSX spreads and forwarding

The spread rule is explicit. A spread the build can read statically is checked
key by key: an inline object literal (or a `const`-bound one) with a
statically known key equal to the policed attribute - in any case - is
`RAW_ATTRIBUTE`, and so is a runtime-computed key (`let` keys count as computed),
a `let`/`var` spread object (its initializer is not what renders), and a direct
same-file write into a spread object after its declaration with a key that is
not statically known to be safe. Anything opaque - `{...props}`, a helper
result, a member access, a conditional - is **allowed on a component**:
forwarding is legitimate, and the emitted artifacts are scanned for the
attribute name instead (`RETAINED_ATTRIBUTE`). On a **DOM element** (a
lowercase JSX tag) the boundary is explicit, because an opaque spread there can
carry the policed attribute under a runtime-computed key that no artifact scan
can see: only a statically readable object literal (checked key by key, nested
spreads follow the SAME rule - an opaque or rest spread nested inside the
literal, `{...{ title: 'safe', ...attrs }}`, is refused too, and a key written
into a rest object after its declaration is refused as well) or a call to the
verified helper `omitTestIdAttribute(props)` is allowed there. A rest binding
is refused outright on a DOM element: binding one exact-case key out
(`const { 'data-testid': _t, ...rest } = props`) does NOT exclude other case
variants, because the HTML parser lowercases attribute names, so `DATA-TESTID`
renders as `data-testid`. The helper removes the reserved key
case-insensitively at runtime in production and passes the props through
unchanged in the E2E lane, so `{...omitTestIdAttribute(rest)}` is the supported
forwarding form - and only the one-argument call is: an explicit attribute or
strip flag is the caller's own decision, which the adapter does not rewrite, so
it is `UNSAFE_SPREAD` on a DOM element. Prop order, getters, `ref`, handlers and
ARIA are preserved; the stripping copy reads every own enumerable value before
it drops the reserved key, so a getter's side effect runs in BOTH lanes.
Anything else on a DOM element is refused with `UNSAFE_SPREAD` and
coordinates. Forward through a component otherwise. Do not rely on
mutation-through-rest tricks: they are not analysed and predictably fail as
`RAW_ATTRIBUTE` or `UNSAFE_SPREAD`.

### What fails the build

All diagnostics carry `file:line:col`:

- `RAW_ATTRIBUTE` - a raw policed attribute in JSX or HTML, or a statically
  readable spread key that names it (see above);
- `UNSAFE_STAMP` - wrong argument count, a stamp attribute that does not match
  the configured `attribute`, a `testIdValue` bound to another attribute, or a
  stamp that omits the attribute name while a custom `attribute` is configured;
- `UNSAFE_SPREAD` - an opaque spread directly on a DOM element (not a literal,
  not a rest binding): it can carry the policed attribute under a
  runtime-computed key; enumerate or project the props, or forward through a
  component;
- `SIDE_EFFECT` - a stamp argument the build cannot prove effect-free (see the
  narrow contract), or a registry-carrying binding whose only readers were
  deleted stamps but whose initializer cannot be deleted (split the computation
  from the ID: `const key = …; const id = ids.app.retry(key)`);
- `TESTID_IN_BUSINESS_CODE` - a test ID read outside a stamp (address it with
  the diagnostic coordinates; the attribute is gone in production, so never use
  it as application state);
- `DANGLING_REFERENCE` - a removed name still read in the rewritten module
  (post-transform net);
- `RETAINED_ATTRIBUTE` - the attribute name reaches an emitted chunk, the HTML
  entry, a `public/` HTML/SVG file, an inline module script that writes HTML,
  or a static `__html` string in React `dangerouslySetInnerHTML`;
- `RETAINED_TEST_ID` - a test ID value the analysis planned to remove still
  appears (as a quoted literal) in an emitted chunk;
- `UNANALYZED_MODULE` - the bundle carries a module the analysis could not
  read. A verbatim query import (`?raw`, `?url`, `?inline`, `?worker`) of a
  module carrying test-metadata markers fails - the raw copy would ship
  unstripped, even when the same file is also imported normally - and so does a
  source file with those markers sitting in `public/`, which Vite copies
  into the output directory untouched. Both an installed dependency's file and a
  sibling directory outside the Vite root are in scope: the query ships the text
  wherever the file lives. Markers are
  STRUCTURAL, not name-based: a package-helper NAME used beyond its binding
  (an alias `defineTestId as declare` counts, and so do SUPPORTED re-export
  chains through local barrels and the root package subpaths
  `playwright-elements/testids` / `playwright-elements`), a
  generated-registry import, a JSX attribute with the policed name, or a string
  literal equal to the attribute / containing an HTML tag that carries it; a
  local function merely NAMED like a helper is not a marker. A `?raw` import of a SAFE module (no
  markers) keeps Vite's semantics and passes; a plain cache-busting query
  (`?v=1`) is an ordinary import. The Vite root is not the boundary: a `?raw`
  import of a module OUTSIDE it (`root: 'app'` reading
  `../shared/Stamped.tsx?raw`) ships the same text and is refused the same way.
  Neither is an installed package: importing `@demo/shared-widget/Fixture.tsx?raw`
  copies that dependency's source (stamp call and path included) into the
  bundle, so the resolved file is read and the report names the import that
  pulled it in. `public/` is the third copy path: Vite copies the directory into
  the output verbatim after the bundle hooks, so a SOURCE file there with
  test-ID markers (`.ts`, `.tsx`, `.js`, …) is refused as `UNANALYZED_MODULE` at
  `public/<file>`, while HTML/SVG there is judged for the attribute name
  (`RETAINED_ATTRIBUTE`). Marker-free `?raw` copies and public files keep their
  Vite semantics - a label that merely spells `testIdProps(example)` is data.

### Registries, module evaluation, artifacts

- A hand-written registry is recognized by positive evidence: an object/array
  literal whose members are statically named plain data or package-builder
  calls, with at least one builder leaf. A module-level config object of plain
  data (`WHITELIST_DOMAINS`, `feedUrls`, `defaults`) is your data, not a
  registry. A generated registry is recognized by its ownership header.
- When the last imported name of a module goes, the import keeps evaluating it
  (`import './x';`) unless the module is this package, a generated registry, a
  package declaring `"sideEffects": false`, or a verified test module (only
  imports/exports of removable modules and `const` builder/plain-data
  declarations). Full removal is limited to those verified test modules.
- A binding that only removed stamps read is removed with them when its value
  is a test ID and its initializer is deletable (`const key =
  keys.items.row('BTC', 42)`, `const titleId = ids.hero.title`); the registry
  module then leaves the bundle. A binding whose initializer cannot be deleted
  (`const key = row.id`, `const v = compute()`) is **kept**, so its computation -
  a getter read, a call, an exception - runs in both modes. Removal is driven by
  the stamps, never by the absence of references, and a Vite **library build**
  keeps the entry's whole export table (`export const`, later `export {}`,
  `export {} from`, re-exports).
- The analysed set is the Vite module graph, not the tsconfig file list: the
  walk starts at the real entries (rollup input, library entry, the module
  scripts of every HTML input) and follows static imports, `import.meta.glob`
  and template/concatenated `import()` with a static directory prefix. A file
  Vite never loads (a co-located test) is not analysed.
- The HTML entry is read as HTML: an attribute name counts only in the name
  position (a `title="data-testid is reserved"` value, a comment or a text node
  is not an attribute), names are ASCII case-insensitive and NOT entity-decoded
  (browsers keep `data-test&#105;d` literal - only attribute VALUES are decoded,
  so `src="/extra/side&period;ts"` loads `/extra/side.ts`), a plain relative
  `src` (`src="extra/side.ts"`) resolves from the HTML page the way Vite resolves
  it, and the content of the raw-text elements (`textarea`, `title`, `style`,
  `script`, `xmp`, `iframe`, `noembed`, `noframes`, `plaintext`) is text.
  `<noscript>` **is** scanned (with scripting disabled its content is DOM). SVG
  and MathML switch the parser mode (`<svg><title data-testid=…>` is real).
  `index.html:line:col` is reported by `transformIndexHtml`; the final HTML
  asset is scanned in memory in `generateBundle` (`order: 'post'`, after every
  `transformIndexHtml` hook, so a post-order injection is caught even with
  `build.write: false`), `closeBundle` re-scans every captured bundle (all
  rollup outputs; on rollup/Vite 5.4.21 also the returned `output`), and
  `writeBundle` scans every emitted file on disk on both engines. Boundary: on
  rolldown-vite (Vite 8) with `build.write: false` a later `generateBundle` hook
  mutates its own bundle copy, which reaches the returned `output` but is
  invisible to earlier plugins - programmatic consumers scan the returned
  `output` for the attribute themselves (see `docs/test_ids.md`). HTML/SVG
  under `public/` (symlinks included) are scanned as sources
  (`public/…:line:col`; skipped when `build.copyPublicDir: false`). A plain
  query on a script `src` (`?v=1`) is cache busting; Vite's special queries keep
  the file out of the analysed graph on purpose and fail as `UNANALYZED_MODULE`.
  An inline module script joins the graph with its static imports, and an
  inline module (or any emitted chunk string literal, including one reached
  through a local `const` binding in the same module:
  `const markup = '<p data-testid="…">…'; el.insertAdjacentHTML(…, markup)`)
  that writes a literal tag carrying the attribute to an HTML SINK
  (`innerHTML`/`outerHTML`, `insertAdjacentHTML`, `document.write`) is refused
  as `RETAINED_ATTRIBUTE`; a TEXT sink (`textContent`) renders the same string
  as text, so it passes.
- Source maps never return removed text: `sourcesContent` is nulled, `names`
  is cleared and every mapping segment's name index is rewritten so the map
  stays decodable - external `.map` assets (string OR binary `Uint8Array`
  sources) and inline `sourceMappingURL` payloads alike, in `generateBundle`,
  `writeBundle` (on disk) and `closeBundle`.
- The artifact scan is collision-aware: a CSS class that spells the same string
  as a test ID value (`className="app-root"` beside `app.root`) is not residue,
  while the attribute name is refused unconditionally. `verify: 'off'` opts out
  of the value scan for a literal collision with your own data you cannot
  rename (default is `'artifacts'`).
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
| `@playwright-elements/testids/stamp` | The shared macro stamp codec: `stampId`, `stampProps`, selectors, `assertNoDuplicateStamps` (browser-safe) |
| `@playwright-elements/testids/macro` | Types-only ambient declaration of the reserved `testIdProps` macro (`/// <reference types="..." />`) |
| `@playwright-elements/testids/vite` | `testIdsPlugin` — `macro: true` mode and strict production stripping (Node-only; not loaded by browser entries) |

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

#### `omitTestIdAttribute<P extends object>(props: P, attribute?: string, strip?: boolean): P`

The verified forwarding helper for DOM elements. Returns `props` unchanged when
test IDs are enabled (the E2E lane); when stripping is on (production) returns a
shallow copy without the reserved attribute, compared **case-insensitively** -
the HTML parser lowercases attribute names, so `DATA-TESTID` renders as
`data-testid`. The copy reads every own enumerable value (the reserved one
included) before it filters, so a getter's side effect runs in BOTH lanes
instead of only where the object is handed to the renderer, and it carries the
object's own enumerable keys as they are - symbol keys, and an own `__proto__`
key defined as a plain property instead of re-pointing the copy's prototype - so
`Object.hasOwn` answers the same in both lanes. Prop order, getters,
`ref`, handlers and ARIA props are preserved. Both Vite lanes recognize this
call by symbol and allow its spread on a DOM element - the ONE-argument form,
which they rewrite with their own verdict (`props, void 0, true` while
stripping, `false` in the E2E lane): the helper's runtime default reads
`process.env`, which a browser bundle does not have, so the flag alone left the
attribute in production. A call with an explicit attribute or strip argument,
and an optional call (`omitTestIdAttribute?.(rest)`), are not rewritten and are
`UNSAFE_SPREAD` on a DOM element; every other opaque or
rest spread there is `UNSAFE_SPREAD` in strict mode and in macro mode alike. Import it from `@playwright-elements/testids/strippable` in macro mode -
the package root re-exports the whole test runtime, which a production graph
must not carry.

```tsx
function Card({ title, ...rest }: Props) {
  return <h1 title={title} {...omitTestIdAttribute(rest)}>Ready</h1>;
}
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

### Macro stamp codec (`/stamp`, browser-safe)

The single shared implementation behind the macro mode (used by the build
transform in dev/E2E, by the generated registry, and callable in tests):

| Export | Meaning |
| --- | --- |
| `TEST_ID_MACRO_NAME` | The reserved macro name (`'testIdProps'`) |
| `STAMP_VALUE_PREFIX` | Value format version prefix (`'pe1.'`) |
| `STAMP_KEY_SEPARATOR` | Dynamic-value separator (`'@'`) |
| `STAMP_RESERVED_SEGMENTS` | Object-unsafe path segments (`constructor`, `prototype`, `__proto__`) |
| `validateStampPath(path): string \| undefined` | Path grammar validation, returns the reason |
| `isStampPath(path): boolean` | Boolean form of the above |
| `validateStampKey(key): string \| undefined` | Runtime key validation (non-empty string) |
| `encodeStampValue(path, key?): string` | The one codec: `pe1.<path>` / `pe1.<path>@<len>:<key>` |
| `parseStampValue(value): ParsedStamp \| undefined` | Inverse of the codec (non-stamp values → `undefined`) |
| `stampId<P>(path: P, key?): TestId<P>` | Typed registry factory leaf; throws on invalid path/key |
| `stampProps(path, key?): Record<string, string>` | Runtime behind the macro in dev/E2E: `{ "data-testid": ... }` |
| `stampSelector(path): string` | Exact selector for a static stamp |
| `stampExactSelector(path, key): string` | Selector for one dynamic instance |
| `stampFamilySelector(path): string` | Selector for the whole path family only |
| `findDuplicateStamps(root?): StampDuplicate[]` | Rendered-DOM duplicate scan (no shadow DOM / iframes) |
| `findDuplicateStampValues(values): StampDuplicate[]` | DOM-free half: the same verdict over the stamp values a `page.$$eval` read |
| `assertNoDuplicateStamps(root?): void` | E2E guard: throws naming every duplicated value |

Types: `ParsedStamp` (`{ path, key? }`), `StampDuplicate` (`{ value, path, key?,
count }`). The ambient macro signature lives in `@playwright-elements/testids/macro`
(types-only export, ships as `macro.d.ts`).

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
