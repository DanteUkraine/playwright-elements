---
layout: default
title: Test IDs Module
---
[Go to Main Page >>](./../README.md)

# Test IDs Module

The Test IDs module is the part of `playwright-elements` that gives your suite a
single, shared source of truth for every `data-testid` value. The same registry
that stamps attributes in your application components is the one your page
objects and tests query against — with **compile-time type safety** and
**build-time removal of test IDs from production bundles**.

This keeps three concerns separate and explicit:

| Concern | Responsibility | Tools (from `playwright-elements`) |
| --- | --- | --- |
| **Build** an ID value | Produce a stable, collision-resistant string | `sid`, `factory`, `bareFactory`, `ns`, `unsafeId` |
| **Emit** an attribute | Stamp `data-testid` onto the DOM (or not) | `testIdProps`, `testIdValue`, `createStrippableAttribute`, `omitTestIdAttribute` |
| **Read** an attribute | Build a selector / WebElement that matches the ID | `$byTestId`, `$byTestIdPrefix`, `$byTestIdContaining`, `$byTestIdEndingWith` |

The read side never strips: the ID *value* is identical in every build mode, so
a unit test, a runtime query, and an e2e spec can all share one selector.

The module enables:

- **Type safety** — each test ID has a branded type, preventing misuse
- **Autocompletion** — IDE support for available IDs
- **Refactoring support** — changes to IDs propagate through the codebase
- **React / Vue / Angular integration** — easy spreading or binding of test ID props
- **Prefix selectors** — convenient selectors for dynamic IDs
- **Production stripping** — `data-testid` removed from prod builds automatically

## Installation

The Test IDs module is included with `playwright-elements` v1.19.0 and later.
Install the full package to get the ID builders, the emission helpers, **and**
the Playwright-bound selectors (`$byTestId`, `$byTestIdPrefix`, ...) that return
`WebElement` instances:

```bash
npm install -D playwright-elements
```

```typescript
import { sid, factory, testIdProps, $byTestId, $byTestIdPrefix } from 'playwright-elements';
```

The Playwright config is synced automatically: when you set
`use.testIdAttribute: 'data-pw'`, the `$byTestId*` selectors follow that
attribute without any per-call argument.

### IDs only, without Playwright in `node_modules`

If you need the ID builders and emission helpers in production application code
or unit tests but do **not** want Playwright or lodash installed, use the
zero-dependency standalone package:

```bash
npm install -D @playwright-elements/testids
```

```typescript
import { sid, factory, testIdProps } from '@playwright-elements/testids';
```

The standalone package provides string selector builders (`testIdSelector`,
`testIdPrefixSelector`, ...) that return CSS strings. The Playwright-bound
`$byTestId*` selectors that return `WebElement` instances live only in the full
`playwright-elements` package. The `playwright-elements/testids` subpath also
works as a backward-compatible alternative (import-time isolation only).

## Production Stripping

Test IDs are a development-time concern, not a production-time concern. The
module automatically strips `data-testid` attributes from production builds —
no manual cleanup needed.

### How It Works

The strip decision is a single build-time-foldable module constant:

- **Default**: `NODE_ENV !== "production"` → **emit** (ids present in dev/test)
- **Override**: `PE_TESTIDS=on|off` overrides `NODE_ENV` in **both** directions

```bash
# Production build (ids stripped):
NODE_ENV=production npm run build

# Production build WITH ids (for e2e lane):
PE_TESTIDS=on NODE_ENV=production npm run build
```

The flag is written as literal `process.env` references so that bundlers
(webpack DefinePlugin, Vite `define`, esbuild `--define`) replace them at build
time, eliminating the dead branch entirely.

### Spread Pattern Incompatibility (Important)

Standard React attribute stripping tools **cannot** strip the spread form:

```typescript
// This is NOT stripped by compiler.reactRemoveProperties or babel-plugin-react-remove-properties:
<div data-testid="literal" {...testIdProps(ids.foo)}>x</div>

// The literal `data-testid` is removed, but the spread survives — silently shipping ids to production.
```

These transforms match `JSXAttribute` by name; `JSXSpreadAttribute` has no name.
Stripping **must** happen inside `testIdProps()`, which is what this module
does. When stripping is on, `testIdProps()` returns a frozen empty object, so
spreading is a no-op.

### Emission Helpers

Two binding styles are supported:

```typescript
import { testIdProps, testIdValue, sid } from 'playwright-elements';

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

A custom attribute name can be passed as the second argument to match a custom
Playwright `use.testIdAttribute` config:

```tsx
<div {...testIdProps(sid('my-button'), 'data-pw')} />
```

### Verifying Stripping (R5)

Mode assertion — cheap, runs in any unit lane:

```typescript
import { testIds, sid } from 'playwright-elements';

it('emits ids in dev and test', () => {
  expect(testIds.enabled).toBe(true);
  expect(testIds.props(sid('submit'))).toEqual({ 'data-testid': 'submit' });
});
```

Artifact assertion — reads the built output:

```bash
# Must find nothing:
NODE_ENV=production npm run build
grep -r 'data-testid' <build output dir> && echo "FAIL: ids in prod build" || echo "OK"

# Override must put them back:
PE_TESTIDS=on NODE_ENV=production npm run build
grep -rq 'data-testid' <build output dir> && echo "OK" || echo "FAIL"
```

### `createStrippableAttribute` — Universal Strippable Primitive

For applications with multiple identity attributes (e.g. `data-testid`,
`data-section-part`, `data-qa`), the `createStrippableAttribute` primitive
provides one mechanism for all of them:

```typescript
import { createStrippableAttribute, sid } from 'playwright-elements';

// Canonical instance for data-testid (uses global flag):
const testIds = createStrippableAttribute('data-testid');

// Never strip (read by production CSS):
const sectionKind = createStrippableAttribute('data-section-kind', {
  enabled: true,
});

// Custom attribute:
const qaIds = createStrippableAttribute('data-qa');

// Usage:
sectionKind.props(sid('hero'));    // { 'data-section-kind': 'hero' } — always emitted
qaIds.props(sid('submit'));        // { 'data-qa': 'submit' } or {} — follows flag
```

### `createTestIds` — Configurable Factory

For isolated attribute configuration without global mutable state:

```typescript
import { createTestIds, sid } from 'playwright-elements';

const myIds = createTestIds({ attribute: 'data-pw' });
myIds.props(sid('submit'));     // { 'data-pw': 'submit' } or {}
myIds.selector(sid('submit'));  // '[data-pw="submit"]'
myIds.value(sid('submit'));     // 'submit' or undefined
```

The `quote(value)` helper (exported from `/strippable`) escapes a value for use
inside a CSS attribute selector literal: backslashes, double-quotes and control
characters (U+0001–U+001F, U+007F as `\XX ` hex escapes, so an ID with a newline
still produces a selector every engine parses). A value containing U+0000 throws:
`\00` decodes to U+FFFD in CSS, so no selector can express NUL.

## Macro mode: the JSX stamp is the single source of a test ID (v1.1.0 RC)

In macro mode one JSX spread is the ONLY declaration of a test ID — components
carry no test-ID imports:

```tsx
<section {...testIdProps("watchlist.root")} />

function WatchlistRow({ rowId, title }: { rowId: string; title: string }) {
  return <li {...testIdProps("watchlist.row", rowId)}>{title}</li>;
}
```

Enable it once in the build config and once for the types:

```ts
// vite.config.ts
import { testIdsPlugin } from '@playwright-elements/testids/vite';
plugins: [testIdsPlugin({ macro: true }), react()],

// src/vite-env.d.ts
/// <reference types="@playwright-elements/testids/macro" />
```

`testIdProps` is a reserved macro name (`TEST_ID_MACRO_NAME`). The `.d.ts` from
`@playwright-elements/testids/macro` (shipped as `macro.d.ts`) types it for the
editor and `tsc`; the plugin provides the runtime in dev, E2E and production
builds — no global browser function. The stamp must be the direct JSX spread on
a DOM element, the last spread when ordinary spreads are present, at most one
per element; transparent parentheses are allowed. Aliases, shadowing the
reserved name, custom components, other call positions, several stamps on one
element and an explicit `data-testid` in JSX all fail the build with
`file:line:col` in both lanes (`MACRO_ALIAS`, `MACRO_SHADOWED`, `MACRO_NON_DOM`,
`MACRO_CALL_POSITION`, `MACRO_MULTIPLE`, `MACRO_NOT_LAST`, `RAW_ATTRIBUTE`).

The first argument is a string literal path: segments start with a lowercase
ASCII letter and contain ASCII letters/digits, dot-separated; empty segments,
`constructor` / `prototype` / `__proto__` (`STAMP_RESERVED_SEGMENTS`) and
leaf/branch conflicts are rejected (`validateStampPath`, `isStampPath`). The
optional key argument must be a simple identifier resolving through the type
checker to a `string` parameter of the current function or a local `const`
initialized before the stamp (`validateStampKey` guards the runtime value);
`row.id`, calls, templates, conditionals and wrappers are rejected
(`MACRO_KEY_FORM`, `MACRO_KEY_BINDING`, `MACRO_KEY_TYPE`, `MACRO_ANALYSIS`).
`const { id } = row` is the same local binding and a branded string
(`string & { readonly __rowId: unique symbol }`) is string-compatible, so both
are accepted; `any`, `unknown`, `number` and `string | undefined` are not.
"Before the stamp" means initialized when the stamp RUNS, and control flow
decides it, not position in the file: a default parameter may read only the
parameters declared before it (the reverse order is `MACRO_KEY_BINDING`, the
shape `tsc` reports as TS2373), a stamp inside the initializer of its own
`const` reads a dead binding, and a `const` in another `switch` branch is never
initialized on the path that reaches the stamp (again `MACRO_KEY_BINDING`, the
shape `tsc` reports as TS2454 and the browser throws `Cannot access ... before
initialization` on at render time). A `for (const rowId of keys)` loop binding
IS initialized by its own iteration, so a stamp in that loop's BODY accepts it —
the right-hand side of `of`/`in` runs BEFORE the first binding exists, so a stamp
there is `MACRO_KEY_BINDING`. A template-literal key type
(`` `bk-${string}` ``) counts as a string.

A key passed at runtime never degrades to the static value:
`ids.watchlist.row(undefined)` and `stampId("watchlist.row", undefined)` throw,
and empty, whitespace-only, wrong-typed and U+0000 keys throw in every lane
(U+0000 has no CSS spelling — `\00` decodes to U+FFFD).

```bash
npx generate-registry --macro        # scans the TSX of the tsconfig project
npx generate-registry check --macro   # read-only CI gate: exit 1 on drift
```

generates `registry.generated.ts` with `ids` / `selectors`:

```ts
ids.watchlist.root                  // TestId<"watchlist.root"> = "pe1.watchlist.root"
ids.watchlist.row("AAPL")           // TestId<"watchlist.row">  = "pe1.watchlist.row@4:AAPL"
selectors.watchlist.root            // '[data-testid="pe1.watchlist.root"]'
selectors.watchlist.row.exact("AAPL")
selectors.watchlist.row.family()
```

One semantic path is declared in exactly one place in the project (a duplicate
stops generation with BOTH locations, `DUPLICATE_PATH`; a leaf/branch conflict
is `LEAF_AND_GROUP`). The CLI and both build lanes judge the same project: the
Vite adapter analyzes every referenced tsconfig with its own program, so a
duplicate in a file the bundle never imports fails the production build AND the
`PE_TESTIDS=on` lane, while one file shared by two subprojects stays ONE
declaration site. `vite dev` re-judges the project against the current text on
every module update: a duplicate added after startup fails the next request with
`DUPLICATE_PATH`, and deleting it clears the failure without a restart.

**The project boundary.** A stamp in a file that no referenced tsconfig includes
is refused in BOTH build lanes with `MACRO_OUT_OF_PROJECT` and the coordinates
of the stamp. The registry is generated from the program, so an out-of-project
file would render an ID the typed registry does not contain (`tsc` and
`generate` never saw it). Add the file to the tsconfig `include`, or move the
stamp into a file the project already includes.

**Spreads in production.** The stamp is removed in production, so any OTHER
spread on that DOM element is the last thing that could still write the
attribute. Macro mode applies the strict lane's rule there: a spread the
analysis can read (an inline literal, a `const`-bound literal, nested spreads)
must not name the attribute in any case spelling (`RAW_ATTRIBUTE`); a key
computed at runtime — `{ [["data", "testid"].join("-")]: "marker" }` — cannot be
excluded at all (`RAW_ATTRIBUTE`); every other spread on a DOM element is
`UNSAFE_SPREAD`. The literal a spread starts as is not the evidence: a write
into that object after its declaration — directly, through an alias, `delete`,
`Object.assign` or a `Reflect` mutator whose key the analysis cannot read — is
judged at the level of the key (`RAW_ATTRIBUTE` when it names the attribute,
`UNSAFE_SPREAD` when the key cannot be read), and so is a `let` key that was
reassigned. A CALL that receives the object is decided by the callee's own
parameter summary when the callee is a function this program declares: a helper
that only reads the object, or writes a key it spells (`function touch(a) {
a.title = … }`), cannot add the attribute and keeps the spread provable, while
one that writes a key it cannot read (`function decorate(o, name) { o[name] =
… }`) or hands the object on to code the analysis never sees is a write. A rest
parameter maps a static element index onto the ARGUMENT, so `items[1][key]`
writes the second argument. Every POSITION counts — `decorate(props, props, key)`
writes the second argument — and so does every way the object travels: a tuple
spread keeps the indices its elements carry (`const args = [props, key] as const;
decorate(...args)`) and the WIDTH it really delivers — what the literal and its
writes put there, floored by the type's required slots and bounded by what the
type allows. A type is a bound, never a fact: `const prefix: [number?] = [];
decorate(...prefix, props)` delivers NOTHING, so `props` is parameter 0 (the one
that writes), while `[42]` shifts it onto the next parameter; a rest tail
(`[...T[]]`) makes the width unknowable and every position open. A member written
after the literal (`const args: [string, Record<string, string>?] = [key];
args[1] = props; decorate(...args)`) is a position, a spread the analysis cannot
enumerate is refused, a container that stores the object is followed
(`const holder = { props }; holder.props[key] = …` writes `props`), a second name
bound to that container is the SAME container (`const alias = holder;
alias.attrs = props; holder.attrs[key] = …` writes `props`) — an alias is not a
copy, and that covers a binding introduced by ASSIGNMENT (`let alias;
alias = holder`) and an alias of a MEMBER (`const alias = state.holder`), an
object pattern's DEFAULT runs only when the member may be undefined (`const
{ attrs = props } = source` binds either value when `source` may lack `attrs`; a
source that always carries it never binds `props`, and a member stored as
`undefined` still does), an assignment pattern hands each target its member
(`({ props: target } = { props })`), a getter hands over the value it returns,
including one read through `this` (`{ attrs: props, get active() { return
this.attrs } }` hands over the receiver's member), an object rest drops the
members the
pattern picks (`const { props: extracted, ...rest } = holder` leaves the
dictionary, so `rest.dictionary[key] = …` is ordinary data), an array rest drops
its prefix and RENUMBERS (`const [first, ...tail] = [{ greeting: 'Before' },
props]` → `tail[0]` is `props`), and a method call on the object is judged
through `this` inside the callee (`update() { Reflect.set(this, key, …) }`). A
helper that writes a key it spells stays provable behind a truthiness guard
(`if (obj) obj.title = …`), because a truthiness test reads the parameter
instead of handing it on; `void obj` evaluates the value and drops it, so a
parameter that spells `void _unused;` is read too. The exemption belongs to the POSITION, not to the
operator: `const target = input || {}` is a handoff, so a write through `target`
is judged like a write through `input`. Bindings are matched by IDENTITY, not by name: a local
`const props` in another function is a different object, so writing to it cannot
refuse the spread, while a write to the same binding is still judged. Ordinary props and the order they
are evaluated in are untouched, and on a component an opaque spread stays legal
prop forwarding. The
verified form is the ONE-argument helper, and the adapter writes the lane's
verdict into that call — `{...omitTestIdAttribute(rest)}` becomes
`omitTestIdAttribute(rest, void 0, true)` while stripping and `..., false` in the
E2E lane — because the helper's runtime default reads `process.env`, which a
browser bundle never has. A call with an explicit attribute or strip argument is
not rewritten (the adapter does not control that decision), so it is
`UNSAFE_SPREAD` on a DOM element — and an OPTIONAL call
(`omitTestIdAttribute?.(rest)`) is refused for the same reason. The stripping
copy carries the object's own enumerable properties, symbol keys included, and
keeps an own `__proto__` key as a plain property, so `Object.hasOwn` answers the
same in both lanes. Import it from
`@playwright-elements/testids/strippable`.

**Production dependencies.** The generated registry is the typed mirror of the
stamps, not an application dependency: a production module that imports it
(relative, aliased, any form) fails the build with `MACRO_REGISTRY_IMPORT`, and
one that imports the package root, the stamp runtime or the builders fails with
`MACRO_RUNTIME_IMPORT` — the registry ships the codec and the path table and the
CJS package entry ships the whole runtime. The audit matches the RESOLVED
target: a `resolve.alias` entry that renames the subpath
(`'@stampRuntime' -> '@playwright-elements/testids/stamp'`), or a RegExp `find`
(`{ find: /^@runtime$/, replacement: '@playwright-elements/testids/stamp' }`),
is refused like the literal specifier, and the diagnostic names the alias and its
target. The finished module graph is audited as well, so a specifier the source
never spells — a `virtual:stamp-runtime` another plugin resolves to the package
with `resolveId` — is refused too, with the importing module and the specifier
that resolved there. A module belongs to the package by its manifest NAME, not
its folder, so a second copy installed from the same tarball under another alias
(`npm install pe-copy@file:…tgz`, then `import { stampId } from 'pe-copy/stamp'`)
is refused as the same runtime, and the diagnostic names that copy. The only package runtime a production
module may import is `/strippable` (the strip helper) or `/selectors`. Set the
`registry` plugin option when the CLI writes the registry elsewhere (default
`src/testIds/registry.generated.ts`); that file is excluded from the legacy scan
and is the path the import audit matches. Legacy `defineTestId` /
`defineTestIdScope` declarations anywhere the project scans fail BOTH lanes with
`LEGACY_DECLARATION`, the same verdict the CLI gives.

**Artifact residue.** A surviving `testIdProps(...)` CALL fails the production
scan (`UNSTRIPPED_MACRO`); text that merely spells `testIdProps(example)` in a
visible label, and a `?raw` copy of a source file, are data and pass.

One stamp may render many times — the product provides a stable unique key
(include the list identity when two lists can hold the same value). Check the
rendered DOM from E2E with a serializable callback plus the DOM-free helper:

```ts
import { findDuplicateStampValues } from '@playwright-elements/testids/stamp';

const values = await page.$$eval('[data-testid]', (elements) =>
  elements.map((element) => element.getAttribute('data-testid') ?? ''));
expect(findDuplicateStampValues(values)).toEqual([]);
```

`assertNoDuplicateStamps(document)` / `findDuplicateStamps(root?)` perform the
same read inside the page; a test file cannot hand them to `page.evaluate`
(Playwright serializes the callback into the browser, where the import is not
defined). Limits: they do not pierce shadow DOM or iframes — pass each shadow
root / iframe document explicitly.

The value format (version `pe1`, `STAMP_VALUE_PREFIX`) is one shared codec —
`encodeStampValue(path, key?)` / `parseStampValue(value)` from
`@playwright-elements/testids/stamp` — used by the E2E transform, the registry
factories (`stampId`) and the selectors (`stampSelector`, `stampExactSelector`,
`stampFamilySelector`; the dev/E2E runtime is `stampProps`,
`STAMP_KEY_SEPARATOR` is `@`): static `pe1.<path>`, dynamic
`pe1.<path>@<len>:<key>` where `<len>` counts UTF-16 code units — unambiguous
for any (path, key) pair incl. separators, quotes, spaces and Unicode.
`selectors.<path>` matches one exact static ID; `.exact(key)` matches the value
the stamp set; `.family()` matches only that path's family. In production the
stamp spread is removed at the AST level before JSX lowering (PE_TESTIDS=on keeps
it in a test build, =off strips in dev); published sourcemaps are sanitized
(`sourcesContent` nulled, `names` cleared), so no ID names reach public
artifacts. `tsc` alone does not prove the plugin is installed — build the real
entry point in CI. Verified: Vite 8.4.1 + plugin-react 6.3.1 + React 19.3.1 +
TypeScript 6.0.3, Node 22/24, Chromium; peer ranges stay open.

Everything published before macro mode keeps working: the legacy builder
(`sid`, `ns`, `factory`, `bareFactory`, `unsafeId`, imported `testIdProps` /
`testIdValue`), `defineTestId` / `defineTestIdScope` with the non-`--macro`
`generate` / `check` / `migrate` / `discover` commands, and `testIdsPlugin({
strip: 'strict' })`. Migration: replace `{...testIdProps(idExpr)}` with
`{...testIdProps("path"[, key])}`, delete the declarations and imports, and
switch the CLI to `--macro` (`LEGACY_DECLARATION` is reported while both exist).

## Declarative IDs, the generated registry, and strict builds (v1.1.0)

Since `@playwright-elements/testids` 1.1.0 you can declare each test ID next to
the component instead of maintaining a handwritten registry — and generate a
typed registry module from those declarations with the bundled CLI. No JSON
manifest and no generator config are required.

```tsx
import { defineTestId, testIdProps } from 'playwright-elements'; // or '@playwright-elements/testids'

const retryId = defineTestId('weather.retry', { type: 'factory' });
const locationId = defineTestId('weather.locationName');
// <button {...testIdProps(retryId(cardId))} onClick={retry}>Retry</button>
// <p {...testIdProps(locationId)}>{city}</p>
```

- The DOM value is the deterministic kebab-case of the path
  (`weather.locationName` → `weather-location-name`); the brand defaults to
  the path and can be overridden with `kind` / `kindMode: 'generic'`.
- Run `npx generate-registry` to produce `src/testIds/registry.generated.ts`
  with `ids`, `selectors`, `selectorScopes`, `testIdAttribute` (and `keys` for
  composite `keyCodec` tuples). `npx generate-registry check` is the read-only
  CI gate (exit `1` on drift). Exit codes: `0` ok, `1` check drift, `2` invalid
  input/incomplete `migrate`, `3` I/O or lock. `migrate --from <file>` converts
  a legacy handwritten `ids` registry — with the public builder's own semantics:
  `sid('market', '', 'label')` becomes `market-label`, `aliasPrefixes` survive a
  comment above the declaration, and an argument the builder would reject
  (`sid('')`) is reported as unsupported instead of guessed. `discover`
  inventories JSX stamps (`registered | candidate | missing | unresolved`); every
  candidate of one element is reported, while identical records from a file
  shared by two referenced subprojects are deduplicated.
- Scopes: declare `defineTestIdScope({ name, parent, target, ... })` from
  `playwright-elements/testIds/registry` (or
  `@playwright-elements/testids/registry`); the generator emits
  `selectorScopes.weatherHeroLocation({ parentKey: 'w1' })` returning
  `{ parent, target }` CSS selectors, which pair with `$byTestId(...).with({...})`
  in page objects.
- Strict production: add `testIdsPlugin({ strip: 'strict' })` from
  `@playwright-elements/testids/vite` to your Vite config to remove the test-ID
  code itself (stamps, `defineTestId` declarations, the bindings they alone
  read, the imports left unused) from the bundle - not just the DOM attribute -
  while `PE_TESTIDS=on` still keeps attributes for a production E2E lane. The
  helpers are recognized **by symbol** through the package's imports: a local
  same-name helper or a shadowed local `ids` proves nothing. The analysed set is
  the Vite module graph: modules reached through `import.meta.glob` or a
  template import with a static prefix are covered too; only what cannot be
  read is refused (`UNANALYZED_MODULE`) - in practice a special query import
  such as `?raw` / `?url` / `?inline` / `?worker` of a module carrying
  test-metadata markers, whose source ships verbatim (also when the same file
  is imported normally alongside). Markers are STRUCTURAL, not name-based: a
  package-helper NAME used beyond its binding (an alias
  `defineTestId as declare` counts, and so do SUPPORTED re-export chains -
  `export { defineTestId as make } from` the package in a barrel, then
  `import { make } from './barrel'` - and the root package subpaths
  `playwright-elements/testids` / `playwright-elements`), a generated-registry
  import, a JSX attribute with the policed name, or a string literal equal to
  the attribute / containing an HTML tag that carries it; a local function
  merely NAMED like a helper is not a marker. A `?raw` import of a safe module (no markers) keeps
  Vite's semantics and passes, and a plain cache-busting query (`?v=1`) is an
  ordinary import. The Vite root is not the boundary: a `?raw` import of a
  module outside it (`root: 'app'` reading `../shared/Stamped.tsx?raw`) ships
  the same text and is refused the same way.
- **The narrow stamp contract.** A stamp is `{...testIdProps(id)}` (plus an
  optional attribute name equal to the configured `attribute`) or
  `attr={testIdValue(id)}`. The ID must be a primitive literal, a
  `defineTestId` / `defineTestIdScope` declaration, a member of the generated
  registry (`ids.card.shell`, `keys.items.row`) or of a hand-written registry
  proven to be plain builder data, or a factory call over one of those
  (`retryId(key)`, `ids.app.retry(key)`), and a registry read must be a fully
  static member path - `ids.app.root` is fine; a computed segment, a call, a
  dynamic index or an opaque alias anywhere on the path (`ids.app[pick()]`,
  `ids.app.retry(key())[0]`) fails, because a call inside the path runs code
  the stamp removal would change. The codec of a factory is resolved by the
  LEAF segment (`ids.app.beta`), not by the first scheme in the namespace. A **key inside a factory call** must
  be a primitive literal or an already-initialized local binding / parameter of
  a primitive type (`string | number | boolean` or a literal union), so
  `const key = row.id; <button {...testIdProps(ids.app.retry(key))}>` is the
  supported form: the key computation stays in the code and runs in BOTH modes,
  in the same branch and order, and only the stamp is removed in production. A
  property read (`ids.app.retry(row.id)`), a call
  (`ids.app.retry(normalize(row.id))`), a template, a conditional, an
  operator, a mutation, `new` or `await` inside the stamp fails with
  `SIDE_EFFECT` and `file:line:col`; compute the key into a `const` before the
  element instead. TS wrappers (`as`, `satisfies`, parens, `!`) are
  transparent. Key *validity* is enforced wherever it can be proven, so both lanes
  behave the same: a statically invalid literal key (`retryId('')`,
  `retryId('   ')`, a codec call with the wrong arity or a wrongly typed
  segment) fails with `SIDE_EFFECT` before the stamp is removed; a `const`-bound
  literal key needs no further proof; any other dynamic key must be provably
  initialized before the stamp reads it (a binding the enclosing call runs
  before its declaration fails - TDZ, also through a `const` alias of the
  call, `const launch = render; launch()`; controls: declare before the call,
  or pass the key as a parameter). The call is matched to the FUNCTION the
  checker resolves, never to the name it is spelled with: `const holder = {
  run: render }; holder.run()` (and `holder['run']()`, a member nested in
  another literal) is the closure and is refused before the key exists, while
  an independent method that happens to be called `render`
  (`const holder = { render() { return 'safe' } }; holder.render()`) is a
  different function and cannot refuse a valid build. The member is read AT THE
  CALL (`holder.render = render` decides what `holder.render()` runs, and so
  does a member reached through another container, `state.holder.run()`, or a
  bound copy, `const run = holder.run.bind(holder)`), so the literal's arrow
  proves nothing once it is overwritten. And a `string`-typed key (a `string`
  still admits `''`, and a `dataset` read typed `string` can be empty at
  runtime) needs a **recognizable guard**: an `if` before the stamp whose test
  checks emptiness whitespace-aware (`!key.trim()`, `key.trim() === ''`,
  `key.trim().length === 0`) and whose branch throws or returns. The guard
  must be UNCONDITIONAL (only blocks between the `if` and the stamp's
  container - a guard inside a branch that may not run does not count), must
  test the SAME SYMBOL the stamp reads (a shadowed binding or a different
  `let` alias proves nothing - guards match by symbol, const-to-const chains
  only), and the checked binding must be IMMUTABLE (`const`, or a parameter
  that is never written - an assignment, `++`/`--`, a `delete`, a destructuring
  target (`[key] = …`, `({ key } = …)`) and a `for (key of …)` head all count;
  a reassigned parameter or `let` ships an unguarded value). The guard is app code and runs in BOTH lanes, so an invalid key
  throws in production too. A `keyCodec` `number` segment must be provably
  finite (`NaN`/`Infinity` are invalid): a literal is checked, a dynamic value
  needs a NEGATED `Number.isFinite(x)` guard (`if (!Number.isFinite(x)) throw …`,
  or `Number.isFinite(x) === false`) in the same unconditional position on the
  same immutable symbol - a positive
  guard has the wrong polarity and lets NaN through, and `Number` must resolve
  to the GLOBAL constructor (a local `const Number = { isFinite: () => true }`
  is app data shaped like a guard, so it proves nothing). The public factories keep their
  runtime behavior. Composite `keyCodec` keys keep their wire format; compute
  them outside the JSX. A stamp-only registry
  import leaves the graph entirely, so the codec travels only inside stamps.
  A `defineTestId` / `defineTestIdScope` declaration is validated with the CLI
  grammar before removal: an option that runs code at module evaluation
  (`defineTestId('app.root', { note: note() })`) fails with `SIDE_EFFECT` and the
  declaration is KEPT, so its side effect runs in both modes; the options are
  NORMALIZED first (computed keys with a static name, spreads of const-bound
  objects, any option order - `type` is read before `keyCodec` is checked), then
  the VALUES are validated (non-empty path/value/prefix, no trailing separator
  in `prefix`, `type` one of `static`/`factory`/`bare`, `keyCodec` only with a
  factory, scope fields non-empty) - a statically invalid value such as
  `defineTestId('app.root', { value: '' })` also fails with `SIDE_EFFECT` and is
  KEPT (the CLI `generate` exits 2; the strict build refuses independently).
- **JSX spreads and forwarding.** A spread the build can read statically is
  checked key by key: an inline object literal (or a `const`-bound one) with a
  statically known key equal to the policed attribute - in any case - is
  `RAW_ATTRIBUTE`, and so are a runtime-computed key, a `let`/`var` spread
  object, and a direct same-file write into a spread object after its
  declaration with a key that is not statically known to be safe. Anything
  opaque (`{...props}`, a helper result, a member access, a conditional) is
  allowed **on a component**: forwarding is legitimate, and the emitted artifacts
  are scanned for the attribute name instead (`RETAINED_ATTRIBUTE`). On a **DOM
  element** (a lowercase JSX tag) the boundary is explicit - an opaque spread
  there can carry the policed attribute under a runtime-computed key that no
  artifact scan can see: only a statically readable object literal (checked key
  by key, nested spreads follow the SAME rule - an opaque or rest spread nested
  inside the literal, `{...{ title: 'safe', ...attrs }}`, fails too, and a key
  written into a rest object after its declaration fails as well) or a call to
  the verified helper `omitTestIdAttribute(props)` is allowed there. A rest
  binding is refused outright on a DOM element: binding one exact-case key out
  (`const { 'data-testid': _t, ...rest } = props`) does NOT exclude other case
  variants - the HTML parser lowercases attribute names, so `DATA-TESTID`
  renders as `data-testid`. The helper strips the reserved key
  case-insensitively at runtime in production and passes props through
  unchanged in the E2E lane, so `{...omitTestIdAttribute(rest)}` is the
  supported forwarding form; prop order, getters, `ref`, handlers and ARIA are
  preserved. Anything else on a DOM element fails with `UNSAFE_SPREAD` and
  `file:line:col`. For deliberate forwarding through a component, project the
  props you need. Do not rely on mutation-through-rest tricks: they are not
  analysed anymore and predictably fail as `RAW_ATTRIBUTE` or `UNSAFE_SPREAD`.
- **Registries and module evaluation.** A hand-written registry is recognised
  by positive evidence: an object/array literal of statically named plain data
  or package-builder calls with at least one builder leaf; a module-level
  config object of plain data is application data, not a registry. A generated
  registry is recognised by its ownership header. When the last imported name
  of a module goes, the import keeps evaluating it (`import './x';`) unless the
  module is this package, a generated registry, a package declaring
  `"sideEffects": false`, or a verified test module (only imports/exports of
  removable modules and `const` builder/plain-data declarations).
- **HTML and artifacts.** The HTML entry is read as HTML - names
  are case-insensitive and counted only in the name position, so
  `title="data-testid is reserved"` is a value; the content of the raw-text
  elements (`textarea`, `title`, `style`, `script`, `xmp`, `iframe`,
  `noembed`, `noframes`, `plaintext`) is text (`<plaintext>` never closes), but
  `<noscript>` is scanned because a browser with scripting disabled parses it
  as markup - and a written attribute fails the build with
  `index.html:line:col`, as does one in an HTML or SVG file under `public/`
  (symlinks included), which Vite copies to the output verbatim after
  `generateBundle` and which is therefore scanned as a source
  (`public/…:line:col`). A SOURCE file under `public/` (`.ts`, `.tsx`, `.js`, …)
  is copied just as verbatim, so one that carries test-ID markers is refused as
  `UNANALYZED_MODULE` at `public/<file>` - the same rule that already refuses a
  `?raw` copy of a stamped module, wherever that module lives: outside the Vite
  root, or inside an installed dependency
  (`import shared from '@demo/shared-widget/Fixture.tsx?raw'` reports the import
  and the resolved file). A marker-free `?raw` copy or public file keeps Vite's
  semantics; the final HTML asset is also scanned in memory in
  `generateBundle` (`order: 'post'`, after every `transformIndexHtml` hook ran),
  so a post-order hook cannot smuggle one in even with `build.write: false`. A
  plugin whose own `generateBundle` runs after the strict plugin's scan
  (`enforce: 'post'` + `order: 'post'`) and rewrites `bundle['index.html'].source`
  is still refused by the `closeBundle` re-scan where all hooks share one mutable
  bundle object (rollup, Vite 5.4.21 - also with `build.write: false`); with
  several rollup outputs EVERY output's bundle is re-scanned, not only the last
  one. `writeBundle` scans every emitted file on disk on both engines. API boundary:
  on rolldown-vite (Vite 8) each `generateBundle` hook gets its own bundle copy
  and no hook after the last one holds the final bundle, so with
  `build.write: false` such a mutation reaches the returned `output` but is
  invisible to earlier plugins — a programmatic consumer verifies the returned
  output itself. The same `closeBundle` pass re-sanitizes every
  captured bundle's source maps (`chunk.map.sourcesContent`, the serialized
  `.map` asset, inline `sourceMappingURL` payloads), so on rollup (Vite 5.4.21)
  a late post-`generateBundle` hook cannot put removed source text back into
  the returned output either - also with `build.write: false` and in every one
  of several outputs; on rolldown-vite (Vite 8) the returned output stays
  outside the API (separate bundle copies per hook), while the files written
  to disk are cleaned in `writeBundle` on both engines. The check parses tags instead of searching text: an attribute
  is a NAME inside a tag, outside quoted values — valueless
  (`<div data-testid id=\"root\">`), valued, and any case all count, while a
  longer name (`data-testid-other`), a plain text mention, a comment, and a
  mention inside another attribute's value (`title=\"a>b\"`,
  `title=\"data-testid = xyz\"`) do not — and neither does markup spelled inside
  a raw-text element: `<textarea><div data-testid="x"></div></textarea>` renders
  as text, so the browser reports no attribute:

  ```ts
  const hasTestIdAttr = (html: string): boolean => {
    // Raw-text elements hold text, never markup: a tag spelled inside
    // <textarea>/<title>/<style>/<script>/<xmp>/<iframe>/<noembed>/<noframes>
    // is not an attribute use. <noscript> IS scanned (with scripting disabled
    // its content is DOM), and <plaintext> has no close tag, so the rest of
    // the file is text.
    const rawText = /^(textarea|title|style|script|xmp|iframe|noembed|noframes)$/i;
    for (let i = html.indexOf('<'); i !== -1; i = html.indexOf('<', i + 1)) {
      if (html.startsWith('<!--', i)) {
        const end = html.indexOf('-->', i + 4);
        if (end === -1) return false;
        i = end + 2;
        continue;
      }
      if (!/[a-zA-Z]/.test(html[i + 1] ?? '')) continue; // closing tag, doctype, PI
      let quote = '';
      let end = i + 1;
      for (; end < html.length; end++) {
        const ch = html[end];
        if (quote) {
          if (ch === quote) quote = '';
        } else if (ch === '"' || ch === "'") quote = ch;
        else if (ch === '>') break;
      }
      const tag = html.slice(i + 1, end);
      const name = /^[a-zA-Z][^\s/>]*/.exec(tag)?.[0] ?? '';
      const inner = tag.slice(name.length);
      for (const attr of inner.matchAll(/([^\s=/>]+)(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]*))?/g)) {
        if (attr[1].toLowerCase() === 'data-testid') return true;
      }
      const lower = name.toLowerCase();
      if (lower === 'plaintext') return false;
      if (rawText.test(name)) {
        // The close must be a REAL `</name>`: `</textarea-preview>` is a
        // different tag and does not end the raw text.
        const hay = html.toLowerCase();
        let close = hay.indexOf(`</${lower}`, end + 1);
        while (close !== -1 && !/[\s/>]/.test(hay[close + 2 + lower.length] ?? '')) {
          close = hay.indexOf(`</${lower}`, close + 1);
        }
        if (close === -1) return false;
        i = close - 1;
        continue;
      }
      i = end;
    }
    return false;
  };

  const out = await build({ build: { write: false } });
  for (const o of Array.isArray(out) ? out : [out]) {
    if (!('output' in o)) continue; // watch mode returns a RollupWatcher, which has no `output`
    for (const chunk of o.output) {
      const text = 'code' in chunk ? chunk.code : 'source' in chunk ? String(chunk.source) : '';
      if (/\.html?$/i.test(chunk.fileName ?? '') && hasTestIdAttr(text)) throw new Error(`test attribute reached ${chunk.fileName}`);
    }
  }
  ```

  Multi-page builds start the analysis at the module scripts of every HTML
  input — page-relative `src` resolves against the page, root-relative against
  the Vite root. The entry scan reads the file as HTML: a `<script>` inside a
  comment never loads, the content of the raw-text elements (`textarea`,
  `title`, `style`, `xmp`, `iframe`, `noembed`, `noframes`, `plaintext`) is
  text, so a `<script src=...>` inside a `<textarea>` is a sample, not an entry;
  attribute values are parsed as values (a `data-note`
  value that mentions `src=...` is not a `src`, and `data-src` is not a `src`),
  and a query on the `src` (`/extra/main.tsx?v=1`) is not part of the file path. Attribute values are
  decoded as the browser decodes them (`/extra/side&#46;ts` loads
  `/extra/side.ts`; attribute NAMES are not decoded - `data-test&#105;d` stays
  the literal name the browser keeps), a plain relative `src`
  (`src="extra/side.ts"`, no `./`) resolves from the HTML page the way Vite
  resolves it, and every script `src` and inline-module import resolves the way
  Vite resolves it: `resolve.alias` applies and a plain query is cache busting,
  while Vite's special queries (`?raw`, `?inline`, `?url`, `?worker`) keep the
  file OUT of the analysed graph when it carries test metadata - it ships
  verbatim and fails as `UNANALYZED_MODULE`.
  An INLINE module script (`<script type="module">import "/extra/side.ts"</script>`)
  is bundled by Vite as a module of the page, so its static imports join the
  graph too. An inline module that writes a literal HTML tag
  carrying the attribute (`document.body.innerHTML += '<p data-testid="…">'`)
  is refused with `RETAINED_ATTRIBUTE` at `index.html:line:col`; a static
  `__html` string in React `dangerouslySetInnerHTML` carrying the attribute is
  refused the same way (render the inner markup as JSX instead). The same scan
  reads every string literal of an emitted chunk, but only at HTML sinks
  (`innerHTML`/`outerHTML`, `insertAdjacentHTML`, `document.write`), including a
  literal reached through a local `const` binding in the same module
  (`const markup = '<p data-testid="…">…'; el.insertAdjacentHTML(…, markup)`);
  a text sink (`textContent`) renders the same string as text, so it passes -
  while a
  plain text mention of the name is not an attribute use — a module Vite bundles outside `tsconfig.include` is still
  analysed instead of failing as `UNANALYZED_MODULE`. The artifact scan is
  collision-aware: a value the application also uses as ordinary data (a CSS
  class that spells the same string) is not reported as residue, while the
  attribute name is refused unconditionally. Because production carries no
  attributes, application code must never read one — key your own logic by an
  identifier you own (`data-card-id`) and read that, never
  `getAttribute('data-testid')`: the stamped read works in the E2E lane and
  compares `null` in production.
- The same removal applies to the registry, not only to the stamp: a binding
  whose only readers were deleted stamps is removed with them when its value is
  a test ID and its initializer is deletable (`const key =
  keys.items.row('BTC', 42)`), and the registry module then leaves the bundle. A
  binding whose initializer cannot be deleted (`const key = row.id`,
  `const v = compute()`) is KEPT on purpose, so its computation - a getter
  read, a call, an exception - runs in both modes; a stamp-only binding that
  carries a test ID but cannot be deleted (a write inside the factory call) is
  refused with `SIDE_EFFECT` - split the computation from the ID. A read of a
  test ID that survives outside a stamp is `TESTID_IN_BUSINESS_CODE`. Removal
  follows the stamps, never the absence of references, so a declaration nothing
  reads is kept - and in a Vite library build the entry module's exports
  (`version`, `defaults`, a later `export { title }`, a re-export from another
  module) are the public surface and are never removed. The emitted chunks are
  then checked against every ID the analysis planned to remove, so a value that
  still reaches the artifact fails the build with `RETAINED_TEST_ID` instead of
  shipping quietly, and a chunk that still carries the policed attribute name
  fails with `RETAINED_ATTRIBUTE` - the net for an opaque spread that really
  forwards it at runtime. `verify: 'off'` disables the value scan for a literal
  that legitimately matches your own data.
- CI gate (GitHub Actions):

```yaml
- run: npx generate-registry check   # exit 1 blocks the PR on registry drift
```

- **Agent guide:** the npm tarball of `@playwright-elements/testids` ships
  `AGENTS.md` — an exhaustive machine-readable reference (entry points,
  `defineTestId` grammar, full CLI contract with exit codes and the diagnostic
  catalog, generated API, scopes, strict Vite rules, `PE_TESTIDS` semantics,
  CI snippets). Point your coding agent at it.

### v1.1.0 API additions

- `defineTestId(path, options?)` — static (default) / `factory` / `bare`;
  `value`, `prefix`, `kind`, `kindMode: 'generic'`, `sharedKind`, `aliases`,
  `keySamples`, `keyCodec`, `note`. See the package README for the full grammar.
- `testIdPathToValue(path)` — the shared kebab-case normalization
  (`weather.locationName` → `weather-location-name`).
- `defineTestIdScope(input)` / `isTestIdScope(v)` — from
  `playwright-elements/testIds/registry` (browser-safe).
- `testIdsPlugin({ strip: 'strict', attribute? })` — from
  `@playwright-elements/testids/vite` (node-only Vite plugin).
- `testIdsPlugin({ macro: true })` — macro mode (see above).
- `@playwright-elements/testids/stamp` — the shared stamp codec:
  `TEST_ID_MACRO_NAME`, `STAMP_VALUE_PREFIX`, `STAMP_KEY_SEPARATOR`,
  `STAMP_RESERVED_SEGMENTS`, `validateStampPath`, `isStampPath`,
  `validateStampKey`, `encodeStampValue`, `parseStampValue`, `stampId`,
  `stampProps`, `stampSelector`, `stampExactSelector`, `stampFamilySelector`,
  `findDuplicateStamps`, `findDuplicateStampValues`, `assertNoDuplicateStamps`
  (+ types `ParsedStamp`, `StampDuplicate`).
- `@playwright-elements/testids/macro` — types-only ambient `testIdProps`
  declaration for macro mode.

## Core Concepts

### TestId Type

`TestId<K>` is a branded string type that represents a test ID. The generic
parameter `K` allows TypeScript to distinguish between different categories of
test IDs. The brand is **structural** (`'pe/testids'`), so two installed copies
of the package produce interoperable types — a realistic hoisting outcome.

```typescript
import { TestId, sid } from 'playwright-elements';

// Create typed test IDs
type ButtonId = TestId<'button'>;
type ContainerId = TestId<'container'>;

const buttonId: ButtonId = sid('submit-button');
const containerId: ContainerId = sid('main-container');

// Type error: cannot assign ContainerId to ButtonId
// const wrong: ButtonId = containerId;
```

### IdFactory

An `IdFactory` is a function that generates test IDs with a consistent prefix.
Each factory exposes its `.prefix` property for use with prefix selectors.

```typescript
import { factory } from 'playwright-elements';

// Create a factory for button IDs
const button = factory<'button'>('btn');

// Generate specific IDs
button('submit');  // Returns: 'btn-submit' as TestId<'button'>
button('cancel');  // Returns: 'btn-cancel' as TestId<'button'>

// Access the prefix
button.prefix;    // Returns: 'btn'
```

## API Reference

All of the following are exported from the main `playwright-elements` entry
point.

### ID builders

#### `sid<K extends string = string>(...parts: Array<string | number>): TestId<K>`

Builds a static ID from one or more kebab-case parts.

```typescript
import { sid } from 'playwright-elements';

// Simple static ID
const submitButton = sid('submit-button');

// ID with multiple parts
const userProfileLink = sid('user', 'profile', 'link');
// Results in: 'user-profile-link'

// Typed static ID
const headerTitle: TestId<'header'> = sid('header-title');
```

#### `ns<K extends string>(): (part: string | number) => TestId<K>`

Creates a namespaced ID helper function. This is a convenience wrapper around
`sid()` that enforces a specific type parameter for all IDs created with it.

```typescript
import { ns } from 'playwright-elements';

// Create a namespace for login-related IDs
const loginId = ns<'login'>();

// All IDs will be typed as TestId<'login'>
const usernameInput = loginId('username-input');  // TestId<'login'>
const passwordInput = loginId('password-input');  // TestId<'login'>

// Useful for organizing IDs by feature
export const ids = {
  login: {
    usernameInput: loginId('username-input'),
    passwordInput: loginId('password-input'),
  } as const,
};
```

#### `factory<K extends string>(prefix: string, opts?: { aliasPrefixes?: ReadonlyArray<string> }): IdFactory<K>`

Creates an ID factory with a specified prefix.

**Parameters:**
- `prefix`: The prefix to use for all IDs generated by this factory
- `opts.aliasPrefixes`: Optional list of other factory prefixes that intentionally share this prefix

```typescript
import { factory } from 'playwright-elements';

// Basic factory
const button = factory('btn');
button('submit');  // 'btn-submit'
button('cancel');  // 'btn-cancel'

// Typed factory
const ruleAction = factory<'rules.rowAction'>('rule-action');
ruleAction('edit');    // 'rule-action-edit' as TestId<'rules.rowAction'>
ruleAction('delete');  // 'rule-action-delete' as TestId<'rules.rowAction'>

// Factory with alias prefixes
const nudgeButton = factory('nudge-button', {
  aliasPrefixes: ['nudge-button'],
});
```

#### `bareFactory<K extends string>(): IdFactory<K>`

Creates a factory whose entire ID is the key (no prefix). Useful for
entity-based IDs where the ID itself is dynamic, such as when an ID is based on
a database ID or other unique identifier. The factory has an empty prefix.

**Note:** Incompatible with `$byTestIdPrefix`, which requires a non-empty
prefix. Use `factory()` instead if you need prefix-based selectors.

**New in v1.19.0**

```typescript
import { bareFactory, testIdProps } from 'playwright-elements';

const ruleRow = bareFactory<'rules.row'>();

// Usage in component
// <div {...testIdProps(ruleRow(ruleId))} />
// Results in: data-testid="123" (if ruleId is 123)

// The factory has an empty prefix
console.log(ruleRow.prefix);  // ''
```

#### `unsafeId(raw: string): TestId`

Adopts a string as a TestId without type safety. This is an **escape hatch** for
third-party IDs or IDs read from fixtures that cannot be statically typed.

**⚠️ Use sparingly** — prefer `sid()` or `factory()` for better type safety.

**New in v1.19.0**

```typescript
import { unsafeId, $byTestId } from 'playwright-elements';

// For third-party components with untyped test IDs
const thirdPartyId = unsafeId('external-component-id');

// Can still be used with selectors
const element = $byTestId(thirdPartyId);
```

#### `isIdFactory(v: unknown): v is IdFactory`

Type guard to check if a value is an IdFactory.

```typescript
import { isIdFactory, factory } from 'playwright-elements';

const myFactory = factory('btn');

if (isIdFactory(myFactory)) {
  console.log(myFactory.prefix);  // 'btn'
}
```

#### `assertNoPrefixCollisions(ids: Record<string, unknown>): void`

Validates that no factory prefix is a prefix of another registered ID unless
explicitly declared as an alias. This catches collision issues like
`factory('btn')` matching a static id `'btn-submit'` — a prefix selector
`[data-testid^="btn-"]` would locate both.

The check uses `prefix + '-'` to match real selector behavior, so
`factory('idx-consent')` does *not* collide with the static ID `idx-consents`
(the latter does not start with `idx-consent-`).

**New in v1.19.0**

```typescript
import { assertNoPrefixCollisions, factory, sid } from 'playwright-elements';

// Define your IDs
const ids = {
  consent: {
    button: factory<'consent.button'>('idx-consent'),
    // This WOULD collide (starts with 'idx-consent-'):
    // container: sid<'consent.container'>('idx-consent-submit'),
  },
} as const;

// Validate at module load time - throws if collisions detected
assertNoPrefixCollisions(ids);

// With alias prefixes (allows intentional collisions)
const nudgeButton = factory('nudge-button', {
  aliasPrefixes: ['nudge-button'],
});
const categoryNudge = factory('nudge-button', {
  aliasPrefixes: ['nudge-button'],
});
// This is allowed because both declare the same prefix as an alias
```

### Emission helpers

#### `testIdProps<K extends string>(id: TestId<K>, attr?: string): Record<string, string>`

Returns props to spread onto a React/JSX element to attach the `data-testid`
attribute. Honours the strip flag: returns a frozen empty object when stripping
is on. `attr` defaults to `'data-testid'`.

```typescript
import { testIdProps, sid, factory } from 'playwright-elements';

// With static ID
function MyButton() {
  return <button {...testIdProps(sid('my-button'))}>Click me</button>;
}

// With factory
const button = factory('btn');
function SubmitButton() {
  return <button {...testIdProps(button('submit'))}>Submit</button>;
}
```

#### `testIdValue<K extends string>(id: TestId<K>): string | undefined`

Returns the test ID value for bound-attribute binding styles (Angular, Vue).
Returns `undefined` when stripping is on, so the framework omits the attribute
entirely.

```typescript
import { testIdValue, sid } from 'playwright-elements';

// Angular:
// <div [attr.data-testid]="testIdValue(sid('my-id'))"></div>

// Vue:
// <div :data-testid="testIdValue(sid('my-id'))"></div>
```

#### `testIds` namespace

`testIds` is the canonical strippable attribute for `data-testid` — the result of
`createStrippableAttribute('data-testid')`. It exposes the same helpers as any
custom instance, bound to `data-testid`, and honours the global strip flag
(`TEST_IDS_ENABLED` / `PE_TESTIDS` / `NODE_ENV`).

```typescript
import { testIds, sid } from 'playwright-elements';

testIds.enabled;                  // boolean — is stripping currently on?
testIds.props(sid('submit'));     // { 'data-testid': 'submit' } when enabled; frozen {} when stripped
testIds.value(sid('submit'));     // 'submit' when enabled; undefined when stripped
testIds.selector(sid('submit'));  // '[data-testid="submit"]' (the selector family never strips)

// Selector family:
testIds.prefixSelector(factory('btn'));   // '[data-testid^="btn-"]'
testIds.containsSelector('user');         // '[data-testid*="user"]'
testIds.endsWithSelector('-button');      // '[data-testid$="-button"]'
testIds.anySelector();                    // '[data-testid]'
```

Emission mode is cheap to assert in any unit lane:

```typescript
expect(testIds.enabled).toBe(true);
expect(testIds.props(sid('submit'))).toEqual({ 'data-testid': 'submit' });
```

### Selectors

The `$byTestId*` functions are one-line wrappers over the shared string
selector builders, so `$byTestId(id)` and `testIdSelector(id)` produce the same
CSS string from one implementation. They return `WebElement` instances and
honour the configured test ID attribute (see
[`setTestIdAttribute`](#settestidattribute--gettestidattribute)).

#### `$byTestId(id: TestId | string, attr?: string): WebElement`

Creates a WebElement that matches an element with an exact `data-testid` value.

> **Why CSS Selector Instead of `getByTestId`?**
>
> Unlike Playwright's native `page.getByTestId()`, the `$byTestId()` function
> creates a CSS attribute selector (`[data-testid="..."]`) rather than using
> Playwright's built-in test ID locator. This design decision was made for the
> following reasons:
>
> 1. **Selector String Compatibility**: Some tests pass an element's
>    `.selector` string into `page.locator()`. If `$byTestId('foo')` returned
>    the bare ID `'foo'`, then `page.locator('foo')` would incorrectly match a
>    `<foo>` HTML tag instead of the intended `[data-testid="foo"]` attribute.
> 2. **Consistency**: The CSS form `'[data-testid="foo"]'` resolves correctly
>    when passed to `page.locator()` and maintains consistency with other
>    selector types.
> 3. **Interoperability**: CSS selectors work seamlessly across all Playwright
>    methods and can be easily composed with other selectors.
>
> Note: The exact-match semantics are identical to Playwright's `getByTestId`.

```typescript
import { $byTestId, sid } from 'playwright-elements';

// With string
const button = $byTestId('submit-button');

// With TestId
const header = $byTestId(sid<'header'>('main-header'));

// Custom attribute (per-call override)
const button = $byTestId(sid('submit-button'), 'data-pw');

// Usage in page object
export const loginPage = {
  usernameField: $byTestId('username-input'),
  passwordField: $byTestId('password-input'),
  submitButton: $byTestId('submit-button'),
};
```

#### `$byTestIdPrefix(factory: IdFactory, attr?: string): WebElement`

Creates a WebElement that matches any element whose `data-testid` starts with
the factory's prefix.

```typescript
import { $byTestIdPrefix, factory } from 'playwright-elements';

// Create a factory
const ruleRow = factory<'rules.row'>('rule-row');

// Select all rule rows
const allRows = $byTestIdPrefix(ruleRow);
// Produces: $('[data-testid^="rule-row-"]')

// Usage in page object
export const rulesList = {
  allRows: $byTestIdPrefix(ruleRow),

  // Get a specific row by filtering
  getRow: (ruleId: string) => allRows.filter({ hasText: ruleId }),
};
```

**Note:** This function matches on `prefix + '-'` to match exactly what
`factory()` produces. For example, `factory('btn')` will match `'btn-submit'`
but not `'btnSubmit'` or a static id `'btntest'`. This prevents collisions with
static IDs that share the prefix.

**Note:** This function throws an error if the factory has an empty prefix
(i.e., was created with `bareFactory`).

#### `$byTestIdContaining(substring: string, attr?: string): WebElement`

Creates a WebElement that matches any element whose `data-testid` contains the
specified substring.

```typescript
import { $byTestIdContaining } from 'playwright-elements';

// Match any ID containing 'user'
const userElements = $byTestIdContaining('user');
// Produces: $('[data-testid*="user"]')
```

#### `$byTestIdEndingWith(suffix: string, attr?: string): WebElement`

Creates a WebElement that matches any element whose `data-testid` ends with the
specified suffix.

```typescript
import { $byTestIdEndingWith } from 'playwright-elements';

// Match any ID ending with '-button'
const buttons = $byTestIdEndingWith('-button');
// Produces: $('[data-testid$="-button"]')
```

#### `setTestIdAttribute` / `getTestIdAttribute`

The `$byTestId*` selectors default to `data-testid`. The attribute name is
synced automatically with your Playwright config: when you set
`use.testIdAttribute: 'data-pw'`, the `testIdAttributeBridge` fixture calls
`setTestIdAttribute('data-pw')` for you, so every `$byTestId*` call follows that
attribute without per-call arguments.

```typescript
import { setTestIdAttribute, getTestIdAttribute } from 'playwright-elements';

// Manual override (rarely needed — the fixture does this from the config):
setTestIdAttribute('data-pw');
getTestIdAttribute(); // 'data-pw'
```

```typescript
// playwright.config.ts
import { defineConfig } from '@playwright/test';

export default defineConfig({
  use: {
    // The $byTestId* selectors follow this attribute automatically:
    testIdAttribute: 'data-pw',
  },
});
```

#### String selector builders

For environments without Playwright (unit tests, runtime code), the same
selectors are available as plain CSS strings. They never strip — the ID value is
identical in every mode:

```typescript
import { testIdSelector, testIdPrefixSelector, testIdContainsSelector, testIdEndsWithSelector } from 'playwright-elements';

testIdSelector(sid('submit-button'));       // '[data-testid="submit-button"]'
testIdPrefixSelector(factory('btn'));       // '[data-testid^="btn-"]'
testIdContainsSelector('user');             // '[data-testid*="user"]'
testIdEndsWithSelector('-button');          // '[data-testid$="-button"]'
```

## Complete Example

Here's a complete example showing how to use the Test IDs module in a project:

### 1. Define Your Test IDs

Create a file `testIds.ts` in your project:

```typescript
// testIds.ts
import { factory, sid, assertNoPrefixCollisions } from 'playwright-elements';

export const ids = {
  // Navigation
  nav: {
    logo: sid<'nav.logo'>('nav-logo'),
    menuButton: sid<'nav.menuButton'>('nav-menu-button'),
    item: factory<'nav.item'>('nav-item'),
  },

  // Forms
  form: {
    input: factory<'form.input'>('form-input'),
    button: factory<'form.button'>('form-button'),
    error: sid<'form.error'>('form-error-message'),
  },

  // Tables
  table: {
    row: factory<'table.row'>('table-row'),
    cell: factory<'table.cell'>('table-cell'),
    header: sid<'table.header'>('table-header'),
  },
} as const;

// Catch prefix collisions at module load time
assertNoPrefixCollisions(ids);
```

### 2. Use in Components

```tsx
// MyComponent.tsx
import { testIdProps } from 'playwright-elements';
import { ids } from './testIds';

// Compute dynamic keys into a const before the element: the strict build
// accepts a literal or a primitive-typed local binding as a factory key and
// removes only the stamp, so the computation runs in both modes; anything
// else inside the stamp fails with `SIDE_EFFECT`.
const logoId = ids.nav.logo;
const menuButtonId = ids.nav.menuButton;

function Navigation() {
  const dashboardId = ids.nav.item('/dashboard');
  const settingsId = ids.nav.item('/settings');
  return (
    <nav {...testIdProps(logoId)}>
      <button {...testIdProps(menuButtonId)}>
        Menu
      </button>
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
      <input
        id={name}
        {...testIdProps(inputId)}
      />
    </div>
  );
}
```

### 3. Use in Page Objects

```typescript
// page-objects/navigation.page.ts
import { $byTestId, $byTestIdPrefix } from 'playwright-elements';
import { ids } from '../testIds';

export const navigation = {
  logo: $byTestId(ids.nav.logo),
  menuButton: $byTestId(ids.nav.menuButton),

  // Get all navigation items
  allItems: $byTestIdPrefix(ids.nav.item),

  // Get a specific navigation item by path
  getItem: (path: string) => $byTestId(ids.nav.item(path)),
};
```

### 4. Use in Tests

```typescript
// tests/navigation.test.ts
import { expect } from '@playwright/test';
import { navigation } from '../page-objects/navigation.page';

test('navigation works', async ({ page }) => {
  await page.goto('/');

  // Check logo is visible
  await navigation.logo.expect().toBeVisible();

  // Check all navigation items
  const items = await navigation.allItems.getAll();
  expect(items).toHaveLength(2);

  // Click on dashboard
  await navigation.getItem('/dashboard').click();

  // Verify navigation
  await expect(page).toHaveURL('/dashboard');
});
```

## Migration from String-based IDs

If you're currently using plain string IDs, here's how to migrate:

### Before

```typescript
// Components
<button data-testid="submit-button">Submit</button>

// Tests
const button = page.getByTestId('submit-button');
```

### After

```typescript
// testIds.ts
import { sid } from 'playwright-elements';

export const ids = {
  buttons: {
    submit: sid<'buttons.submit'>('submit-button'),
  },
} as const;

// Components
import { testIdProps } from 'playwright-elements';
import { ids } from './testIds';

const submitButtonId = ids.buttons.submit;

<button {...testIdProps(submitButtonId)}>Submit</button>

// Tests
import { $byTestId } from 'playwright-elements';
import { ids } from './testIds';

const button = $byTestId(ids.buttons.submit);
```

## Best Practices

1. **Centralize ID Definitions**: Keep all test ID definitions in a single
   file or a dedicated module (e.g., `testIds.ts` or `testIds/` directory).

2. **Use Type Parameters**: Always provide explicit type parameters for better
   type safety:
   ```typescript
   // Good
   const button = sid<'main.button'>('main-button');

   // Less good (loses type specificity)
   const button = sid('main-button');
   ```

3. **Organize by Feature**: Group related IDs together in your registry:
   ```typescript
   export const ids = {
     auth: {
       loginButton: sid<'auth.loginButton'>('login-button'),
       logoutButton: sid<'auth.logoutButton'>('logout-button'),
     },
     dashboard: {
       // ...
     },
   } as const;
   ```

4. **Use Factories for Dynamic IDs**: When you have multiple similar elements
   (e.g., list items, table rows), use factories:
   ```typescript
   const listItem = factory<'list.item'>('list-item');

   // In component: compute the ID first, then stamp it.
   const itemId = listItem(item.id);
   <li {...testIdProps(itemId)} />

   // In test
   const allItems = $byTestIdPrefix(listItem);
   ```

5. **Avoid String Literals**: Never write `data-testid` strings directly in
   your components or tests. Always use the centralized IDs.

6. **Test Your IDs**: Consider adding tests to verify that all IDs in your
   registry are unique and follow your naming conventions.

## TypeScript Configuration

For optimal type checking with branded types, ensure your `tsconfig.json` has:

```json
{
  "compilerOptions": {
    "strict": true,
    "exactOptionalPropertyTypes": true
  }
}
```

## Enforcing Test IDs with Lint Rules and Git Hooks

Type safety stops you from mixing IDs at compile time, but it cannot force an
engineer to add a test ID to a new component in the first place. A component
without a test ID is invisible to `$byTestId` and degrades the testability of
the whole frontend. Two mechanical guards close that gap locally, before CI.

Both accept only the package helpers (`testIdProps(`, `testIdValue(`). A raw
`data-testid="..."` attribute is **not** a valid stamp: it bypasses the
registry, the strict Vite adapter rejects it as `RAW_ATTRIBUTE`, and a guard
that accepts it teaches the one pattern the library cannot strip.

### 1. Lint rule (preferred)

ESLint already runs over your source in the lint job, reports an exact
location, and needs no parsing code of its own. With a flat config:

```javascript
// eslint.config.js
export default [
  {
    files: ['**/*.{js,jsx,ts,tsx}'],
    rules: {
      'no-restricted-syntax': ['error',
        // A raw attribute on a JSX element. `data-testid={testIdValue(id)}` is
        // the allowed form, so it is excluded from this selector.
        {
          selector:
            "JSXAttribute[name.name=/^data-(testid|pw)$/]" +
            ":not(:has(CallExpression[callee.name='testIdValue']))",
          message: 'Raw test-ID attribute: use {...testIdProps(id)} from the registry.',
        },
        // A raw attribute name inside an object spread: {...{'data-testid': 'x'}}
        {
          selector: 'Property[key.value=/^data-(testid|pw)$/]',
          message: 'Raw test-ID attribute in a spread: use {...testIdProps(id)}.',
        },
        // A stamp with no ID renders the attribute with an undefined value.
        {
          selector: "CallExpression[callee.name='testIdProps'][arguments.length=0]",
          message: 'testIdProps() needs an ID argument.',
        },
        // testIdValue() is only meaningful inside a JSX attribute value, not as a
        // JSX child and not in a variable.
        {
          selector: "CallExpression[callee.name='testIdValue'][parent.parent.type!='JSXAttribute']",
          message: 'testIdValue() belongs in an attribute value: data-testid={testIdValue(id)}.',
        },
        // Hand-built selector literals in test code drift from the registry.
        {
          selector: 'Literal[value=/^\\[data-(testid|pw)=/]',
          message: 'Hand-built selector: use $byTestId(id) / testIdSelector(id).',
        },
      ],
    },
  },
];
```

The block assumes your existing TypeScript/JSX parser setup; only the rule is
shown. Details verified on ESLint 10:

- `JSXAttribute[name.name=...]` and `Property[key.value=...]` match. The
  `Property[key.name=...]` form of the second selector matches nothing, so a
  spread `{'data-testid': 'x'}` would slip through with it.
- `:not(JSXExpressionContainer > *)` looks right for the `testIdValue` rule and
  matches nothing at all; `[parent.parent.type!='JSXAttribute']` is the form that
  rejects both a JSX child and a variable while keeping
  `data-testid={testIdValue(id)}` valid.
- Keep the guard in the same lint run as the rest of the source, and run that
  lint run in CI as well as in the hook, so a `--no-verify` commit still fails
  on the pull request.

### 2. Shell guard (projects without a linter on components)

[husky](https://typicode.github.io/husky/) plus a small script is enough when
the frontend is not linted. It checks staged component files and fails in two
cases: a raw test-ID attribute, or an interactive element (`<button`,
`<input`, `<a `, `<select`, ...) with no stamp at all.

```bash
#!/bin/bash
# Pre-commit guard: staged components must stamp test IDs, never raw attributes.
set -uo pipefail

INTERACTIVE='<(button|input|a |select|textarea|form )[ >]'
STAMP='testIdProps\(|testIdValue\('
# data-testid={testIdValue(id)} is the allowed form; everything else is raw.
RAW_ATTR='data-(testid|pw)[[:space:]]*='
ALLOWED='data-(testid|pw)[[:space:]]*=[[:space:]]*\{[[:space:]]*testIdValue\('
GLOB='*.tsx *.jsx *.vue *.svelte'

STATUS=0

for file in $(git diff --cached --name-only --diff-filter=ACMR -- $GLOB); do
  [ -f "$file" ] || continue

  # A raw attribute can never be stripped, so it is always a defect.
  while IFS= read -r hit; do
    echo "FAIL $file:$hit"
    echo "     raw test-ID attribute; use {...testIdProps(id)} from the registry"
    STATUS=1
  done < <(grep -En "$RAW_ATTR" "$file" | grep -Ev "$ALLOWED")

  # Otherwise a component file needs at least one helper stamp.
  grep -Eq "$INTERACTIVE" "$file" || continue
  grep -Eq "$STAMP" "$file" && continue

  echo "FAIL $file"
  echo "     interactive element without a test ID stamp"
  STATUS=1
done

exit $STATUS
```

Make it executable:

```bash
chmod +x scripts/check-test-ids.sh
```

### 3. Wiring the hook

```bash
npm install -D husky
npx husky install
npx husky add .husky/pre-commit "npm run check:testids"
chmod +x .husky/pre-commit
```

Add the npm script:

```json
{
  "scripts": {
    "check:testids": "./scripts/check-test-ids.sh"
  }
}
```

A commit that adds a `<button>` without a stamp, or that reintroduces a raw
attribute, is rejected locally:

```text
FAIL src/components/PayButton.tsx
     interactive element without a test ID stamp
exit status 1
```

### What this guarantees

| Layer | What it enforces |
| --- | --- |
| **TypeScript** (`TestId<K>`) | You cannot mix an `auth.username` ID with a `nav.link` ID |
| **`assertNoPrefixCollisions`** | Factory prefixes do not accidentally match static IDs |
| **Lint rule / pre-commit hook** | Every interactive element carries a helper stamp, never a raw attribute |
| **`generate-registry check`** | The committed registry matches the declarations (exit `1` on drift) |
| **Strict Vite build** | Declarations, stamps and their chains are removed from the production bundle |

Together they make the testability of the frontend a first-class, enforced
property rather than a convention: the registry is complete, type-checked,
collision-free, and stripped from the production artifact. The last row is the
mechanical proof — a build that still contains a stamp, a raw attribute or a
test ID in business logic fails instead of shipping.

## See Also

- [WebElement API](web_element.md) - The core WebElement class
- [Best Practices](best_practices.md) - Recommended patterns and tips
- [Migration Guide](migration_guide.md) - Migrating from previous versions
