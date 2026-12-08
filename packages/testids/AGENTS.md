# AGENTS.md — `@playwright-elements/testids` v1.1.0 agent guide

Exhaustive, machine-readable instructions for using this package **autonomously
in any project** (with or without Playwright, with npm or Bun, with Vite or
another bundler). Humans: start at `README.md` in this package; the site page
is `docs/test_ids.md` in the `playwright-elements` repo.

## 0. Install

```bash
npm install -D @playwright-elements/testids        # IDs only, zero-dep, no Playwright
# or for the full framework (adds $byTestId* WebElement selectors):
npm install -D playwright-elements
```

Requires TypeScript in the project for the CLI (`npm i -D typescript`, any
supported version >= 5; if missing, the CLI prints `TYPESCRIPT_MISSING` with
the install command and exits 2). Node >= 22 or Bun for the bin.

## 1. Entry points (import map)

| Import | Contents | Environment |
| --- | --- | --- |
| `@playwright-elements/testids` | everything below (re-export) | browser/node |
| `@playwright-elements/testids/builder` | `sid`, `factory`, `bareFactory`, `ns`, `unsafeId`, `testIdProps`, `testIdValue`, `isIdFactory`, `assertNoPrefixCollisions`, `defineTestId`, `testIdPathToValue` + types | browser/node |
| `@playwright-elements/testids/strippable` | `TEST_IDS_ENABLED`, `quote`, `createStrippableAttribute`, `testIds`, `createTestIds`, `omitTestIdAttribute` + types | browser/node |
| `@playwright-elements/testids/selectors` | `testIdSelector`, `testIdPrefixSelector`, `testIdContainsSelector`, `testIdEndsWithSelector` (CSS strings) | browser/node |
| `@playwright-elements/testids/registry` | `defineTestIdScope`, `isTestIdScope` + scope types | browser/node |
| `@playwright-elements/testids/stamp` | macro stamp codec: `TEST_ID_MACRO_NAME`, `STAMP_VALUE_PREFIX`, `STAMP_KEY_SEPARATOR`, `STAMP_RESERVED_SEGMENTS`, `validateStampPath`, `isStampPath`, `validateStampKey`, `encodeStampValue`, `parseStampValue`, `stampId`, `stampProps`, `stampSelector`, `stampExactSelector`, `stampFamilySelector`, `findDuplicateStamps`, `findDuplicateStampValues`, `assertNoDuplicateStamps` + types `ParsedStamp`, `StampDuplicate` | browser/node |
| `@playwright-elements/testids/macro` | types-only ambient declaration of the reserved `testIdProps` macro (`/// <reference types="@playwright-elements/testids/macro" />`) | types only |
| `@playwright-elements/testids/vite` | `testIdsPlugin` (`macro: true` macro mode, `strip: 'strict'`) | **node only** (Vite config) |
| `generate-registry` (bin) | CLI, see §4 | **node only** |

Full-package equivalents: `playwright-elements` (main), `playwright-elements/testids`,
`playwright-elements/testIds/builder`, `playwright-elements/testIds/selectors`,
`playwright-elements/testIds/registry`, `playwright-elements/testIds/stamp`. The full package adds Playwright-bound
`$byTestId`, `$byTestIdPrefix`, `$byTestIdContaining`, `$byTestIdEndingWith`.

## 2. Declaring IDs — `defineTestId` (v1.1.0, recommended)

Declare next to the component. It is a typed runtime value AND a statically
analyzable declaration for the CLI. No JSON manifests.

```tsx
import { defineTestId, testIdProps } from '@playwright-elements/testids';

const retryId = defineTestId('weather.retry', { type: 'factory' });
const locationId = defineTestId('weather.locationName');            // static (default)
const rawId = defineTestId('raw.entity', { type: 'bare' });         // whole ID is the key

<section {...testIdProps(defineTestId('weather.hero', { type: 'factory' })(cardId))}>
  <p {...testIdProps(locationId)}>{city}</p>
  <button {...testIdProps(retryId(cardId))} onClick={retry}>Retry</button>
</section>
```

Grammar (strictly validated by the CLI; violations get `file:line:col`):

- `path`: string literal, dot-separated, 1–64 segments, each a TS identifier;
  `__proto__`/`constructor`/`prototype` are rejected (`DECLARATION_PATH`).
- `type`: `'static'` (default) | `'factory'` | `'bare'`.
- `value` (static only): explicit DOM value. `prefix` (factory only): explicit
  prefix, must not end with `-`.
- Default value/prefix = `testIdPathToValue(path)` — deterministic kebab-case:
  `weather.locationName` → `weather-location-name`, `marketWatchlist.row` →
  `market-watchlist-row`, `HTTPRequest.x` → `http-request-x`, `range24h.a` →
  `range24h-a`. Labels, file names, line numbers, list indices, random values
  are never used.
- `kind`: explicit brand (overrides path). `kind: 'string'` means
  `TestId<'string'>`. `kindMode: 'generic'` keeps `TestId<string>`. `kind` and
  `kindMode` are mutually exclusive.
- `sharedKind: true`: documented shared brand for several entries (required on
  ALL entries sharing a brand, else `DUPLICATE_KIND`).
- `aliases` (factory only): `[{ target: 'other.path', reason: '...' }]` —
  directed prefix-overlap permission, required in each direction for equal
  prefixes (`INVALID_ALIAS` / `PREFIX_COLLISION` otherwise). Rendered into
  `aliasPrefixes` and cross-checked by `assertNoPrefixCollisions`.
- `keySamples`: `[1, '1', ['BTC', 42]]` — serialized key samples checked for
  collisions (`KEY_COLLISION`, `INVALID_KEY`). Plain factory: `f(1) === f('1')`;
  `bare(0) === '0'`. A sample is a value the factory really emits, so it is also
  matched against other factories' `prefix + '-'` selectors: a bare
  `keySamples: ['items-row-x']` inside `defineTestId('items.row', { type:
  'factory' })` fails with `PREFIX_COLLISION` and both declaration locations.
  Bare keys that are not declared as samples are outside static checking.
- `keyCodec` (factory only): `['string', 'number']` — composite key tuple.
  Emits `keys.<path>(symbol, time)` with strict tuple typing; wire format
  `v1` + segments `<s|n><UTF-16 length>:<value>` (`-0` ≠ `0`, number ≠ string,
  length guards against separator/Unicode collisions). Codec is versioned;
  a generator upgrade never changes an already-declared serialization.
  A `keySamples` tuple is only serializable through a codec, so a tuple without
  `keyCodec` — or one whose arity does not match it — is a `DECLARATION_TYPE`
  at the declaration, not a failure inside the encoder.
- `note`: free-form string carried into the generated registry.
- Options accept ONLY literals: strings, finite numbers, arrays, literal
  objects, parens, `as const`/`satisfies`. Unknown fields, duplicate keys,
  computed values, spreads → `UNKNOWN_OPTION` / `DUPLICATE_OPTION` /
  `DECLARATION_GRAMMAR` with coordinates.

Declaration sites recognized: top-level `const`, `const` inside a component,
shared `*.testids.ts`, inline in JSX as above. Named/aliased/namespace imports
and limited re-export chains count; a shadowed local function does NOT.
Importing the same symbol into several components is ONE declaration; two
independent declarations of the same path → `DUPLICATE_PATH` (both locations
reported).

Legacy builders (`sid`, `factory`, `bareFactory`, `ns`, `unsafeId`,
`testIdProps`, `testIdValue`) keep working unchanged — see README API reference.

## 2b. Macro mode — the JSX stamp is the single declaration source (v1.1.0 RC headline)

Components declare test IDs with a reserved macro and NO imports:

```tsx
<section {...testIdProps("watchlist.root")} />
<li {...testIdProps("watchlist.row", rowId)}>{title}</li>
```

Setup (once per product): `testIdsPlugin({ macro: true })` in `vite.config.ts`
plus `/// <reference types="@playwright-elements/testids/macro" />` in one
`.d.ts` (the shipped `macro.d.ts` declares the global). The plugin runs in
serve AND build: dev/E2E rewrite the callee to `stampProps` from `/stamp`
(injected import), production removes the whole stamp spread at the AST level
before JSX lowering. `PE_TESTIDS=on` keeps attributes in a build (E2E lane),
`PE_TESTIDS=off` strips in dev, otherwise build strips and serve keeps.

Contract (shared analyzer `src/cli/stamps.ts`, used by BOTH the CLI `--macro`
and the plugin, so generator and transformer always agree):

- Position: direct JSX spread on a DOM element (lowercase tag), at most one
  stamp per element, LAST among the spreads when ordinary spreads exist;
  transparent parentheses around the call allowed.
- Rejected with `file:line:col` in both lanes: `MACRO_ALIAS` (alias/use as a
  value), `MACRO_SHADOWED` (the reserved name bound locally), `MACRO_CALL_POSITION`
  (call outside a JSX spread), `MACRO_NON_DOM` (custom component), `MACRO_MULTIPLE`,
  `MACRO_NOT_LAST`, `RAW_ATTRIBUTE` (an explicit attribute in JSX in ANY case
  spelling — `DATA-TESTID` counts, the HTML parser lowercases names — a key of a
  statically readable spread: an inline object literal, or one reached through a
  `const` binding/alias, nested spreads included, AND a key computed at runtime
  — `{ [["data","testid"].join("-")]: "x" }` cannot be excluded at all),
  `UNSAFE_SPREAD` (every other spread on a DOM element: in production the stamp
  is gone and such a spread is the last thing that could write the attribute;
  on a component opaque forwarding stays legal), `MACRO_OUT_OF_PROJECT` (a stamp
  in a file no referenced tsconfig includes — the registry is generated from the
  program, so the build refuses to invent an ID it cannot contain),
  `MACRO_NO_ARGUMENTS`, `MACRO_TOO_MANY_ARGUMENTS`,
  `MACRO_PATH_NOT_LITERAL`, `MACRO_INVALID_PATH`, `MACRO_KEY_FORM`,
  `MACRO_KEY_BINDING`, `MACRO_KEY_TYPE`, `MACRO_ANALYSIS` (keyed stamp without a
  checker — never a silent pass), `UNANALYZED_MODULE` (unanalyzed bundled TSX),
  `UNSTRIPPED_MACRO` / `RETAINED_TEST_ID` (artifact scan in a stripping build).
- The object a non-stamp spread reads is judged AT THE SPREAD, in the macro lane
  only: a mutator whose key the analysis cannot read
  (`Reflect.set(props, attr, …)`, `Object.defineProperty(props, attr, …)`), a
  `let` key that was reassigned (`let name = 'title'; name = attr;
  props[name] = …`), and a CALL that receives the object are writes. A call is
  decided by the callee's own parameter summary when the callee is a function the
  program declares — a helper that only reads the object, or writes a key it
  spells (`function touch(a) { a.title = … }`), cannot add the attribute and
  keeps the spread provable, while one that writes a key it cannot read
  (`function decorate(o, name) { o[name] = … }`), hands the object on (a return,
  a store, `arguments`, an unresolved call), or is re-entered through a cycle
  does not — and by the argument index otherwise, so a rest parameter maps
  `items[1]` onto the SECOND argument. EVERY position is judged, not only the
  first: `decorate(props, props, attr)` writes the second one, and the positions
  are counted LEFT TO RIGHT with every preceding argument accounted for, so
  `decorate(false, ...args)` hands the object to parameter 1 — the position the
  callee writes — not to the flag. So is every way the object can travel: a
  TUPLE spread keeps the indices its elements carry after that offset
  (`const args = [props, key] as const; decorate(false, ...args)`), and it reads
  those elements AT THE CALL, not at the literal that first spelled them
  (`const args = [{}, key]; args[0] = props; decorate(...args)` hands over
  `props`), a spread this analysis cannot enumerate is refused outright (as is
  any argument after it: its position is unknowable — and the WIDTH a tuple
  delivers is the one it really has: what the literal and its writes put there,
  floored by the type's required slots and bounded by what the type allows. A
  type is a bound, never a fact: `const prefix: [number?] = [];
  decorate(...prefix, props)` delivers NOTHING, so `props` is parameter 0 (the
  one that writes), while `[42]` shifts it onto the next parameter; a rest tail
  (`[...T[]]`) makes the width unknowable and every position open), a CONTAINER
  that stores the object is followed
  at any depth (`const holder = { inner: { props } }; holder.inner.props[key] =
  …` mutates props, `holder.other = …` does not), a member picked by
  DESTRUCTURING is the member it picks (`const { props: target } = holder`,
  `const [first] = [holderEntry]`, a nested pattern too), an
  alias bound by ASSIGNMENT is the same object (`let alias: typeof props;
  alias = props; alias[key] = …`, and `holder.inner = { props }` stores it — as
  does a member ASSIGNED a container two levels down, `holder.inner.props =
  props`, which is what `holder.inner.props[key] = …` then writes through), a
  container bound to a second name is the SAME container (`const alias = holder;
  alias.attrs = props; holder.attrs[key] = …` writes props: an alias is not a
  copy — and that covers a binding introduced by ASSIGNMENT (`let alias;
  alias = holder`) and an alias of a MEMBER (`const alias = state.holder`), a
  getter reading `this` (`{ attrs: props, get active() { return this.attrs } }`
  hands over the receiver's member), an OBJECT PATTERN's DEFAULT runs only when
  the member may be undefined (`const { attrs = props } = source` binds either
  value when `source` may lack `attrs`; a source that always carries it never
  binds `props`, and a member stored as `undefined` still does), an ASSIGNMENT
  pattern hands each target its member
  (`({ props: target } = { props })`, `[first, ...tail] = …`, a nested pattern
  and a member target too), a GETTER hands over the value it returns
  (`const holder = { get attrs() { return props } }`; every `return` joins the
  union), an object REST keeps the members the pattern does not pick and drops
  the ones it does (`const { props: extracted, ...rest } = holder` → `rest`
  holds the dictionary only, so `rest.dictionary[key] = …` stays ordinary data,
  while `rest.props[key] = …` after `const { title, ...rest } = holder` is a
  write into props), and an ARRAY REST drops its prefix and RENUMBERS the window
  it keeps (`const [first, ...tail] = [{ greeting: 'Before' }, props]` → `tail[0]`
  is props; with `[props, dictionary]` it is the dictionary), a
  CONDITIONAL container is the union of its branches (`left ? { first: props } :
  { second: props }` reports the object under BOTH names; keeping the first
  branch lost the second, and `??`, `||` and `&&` pick one of two values the
  same way), and a member whose NAME is computed at runtime (`{ [slot]: props }`)
  keeps its VALUE: the container records it as an unnamed member, an unknown
  name reads every named member plus every unnamed one, and a spelled name reads
  the same union (because `slot` may evaluate to it) — so
  `holder[slot].props[key] = …` is refused while a dictionary read at a computed
  key (`dictionaries[locale][token] = 'After'`) stays ordinary data. An unknown
  NAME is not an unknown VALUE: only an unbounded member set (a union past the
  depth cap) makes every read unprovable, and running out of depth is
  UNCERTAINTY, never an empty answer — a chain longer than the walk
  (`page.layout.…attrs.props[key] = …`) resolves to "may be anything" and the
  write is judged. A container may store ITSELF (`holder.self = holder`): the
  reference is recorded and every comparison over the shape is cycle-safe, so
  the analysis always TERMINATES (a cycle that never writes props stays
  provable, a write reached through it is refused), and
  a method call on the object is judged through `this` inside the callee
  (`update() { Reflect.set(this, key, …) }`, `this[key] = …`, `return this`),
  where `this` is the receiver — argument 0. An OPTIONAL call is a call
  (`decorate?.(props, key)`, `props.update?.(key)`, `inner?.(first)`): nothing
  here can prove the callee is undefined, so it is judged exactly like the plain
  form. Bindings are matched by IDENTITY (the symbol the checker resolves),
  not by name: a local `const props` in another function is a different object,
  so a write to it cannot refuse the spread, while the same binding in the same
  scope is still judged. The strict lane keeps its own published contract for
  calls (the artifact scan); see §5.
- Path grammar (`validateStampPath`): dot-separated segments, each
  `[a-z][a-zA-Z0-9]*`; no empty segments; `constructor`/`prototype`/`__proto__`
  reserved; ≤32 segments, ≤256 chars. File name/line/scan order never matter.
- Key argument: a simple identifier resolving via the TS checker to a
  `string`-typed parameter of the current function or a local `const`
  initialized before the stamp. Accepted forms: a plain `const`, a destructured
  `const { id } = row` (the symbol declares a BindingElement; its
  VariableDeclaration owns the initializer) and string-compatible TYPES —
  `string`, string literals, unions of those, and branded intersections
  (`string & { readonly __rowId: unique symbol }`). Rejected: `any`/`unknown`,
  non-string primitives, `string | undefined`, let, TDZ, imports/module-level,
  property reads, calls, templates, conditionals, assignments.
  "Initialized before the stamp" is enforced as WHEN IT RUNS, not where it is
  written, and it is decided by CONTROL FLOW (`isLiveAt`): the declaration must
  share the statement list with the statement that reaches the stamp and precede
  it, or sit in an enclosing block before that block's statement. A stamp inside
  its own initializer is dead; a `const` in another `switch` branch (or another
  `if` block) is dead on the path that reaches the stamp even though its
  initializer ended earlier in the text (TS2454, and the browser throws at
  render time); inside a parameter default initializer only parameters declared
  BEFORE that parameter count (the reverse order is TS2373). A
  `for (const rowId of keys)` binding is live in that loop's BODY only — the
  right-hand side of `of`/`in` is evaluated BEFORE the first binding exists, so a
  stamp there is `MACRO_KEY_BINDING` even though it sits inside the loop node —
  and a template-literal type (`\`bk-${string}\``) is string-compatible. Runtime guard: empty,
  whitespace-only, wrong-typed and U+0000 keys throw in every entry
  (`validateStampKey`); a passed `undefined` throws too — `encodeStampValue`/
  `stampId`/`stampProps` take the key as a rest tuple (`StampKeyArgument`) so a
  dynamic stamp can never degrade to its static value.
- Uniqueness: one path = one declaration in the whole project (duplicate →
  `DUPLICATE_PATH` with both locations; leaf/branch → `LEAF_AND_GROUP`), even in
  mutually exclusive branches. Both build lanes run the SAME cross-file check as
  the CLI (`dedupeStamps` by path+location, then `validateStamps`): it runs at
  `buildStart` over every referenced tsconfig and again at `buildEnd` with the
  modules Vite actually transformed, so `PE_TESTIDS=on` and production agree and
  a duplicate in a file the bundle never imports still fails. One file shared by
  two subprojects is ONE declaration site, not a duplicate. `vite dev` re-runs
  the project analysis when a module's text changes and judges the CURRENT text
  on every transform: a duplicate added after startup fails the next request
  (500 + `DUPLICATE_PATH`, the other location in `related`), removing it clears
  the failure without a restart. The verdict is the CURRENT set in EITHER request
  order: a per-module record of a file the project analysis owns is dropped
  before the uniqueness check, so after two files are saved at once
  (`A: watchlist.root -> watchlist.renamed`, `B: watchlist.helper -> watchlist.root`)
  asking B first answers 200 instead of reporting the path A had already
  released; a real duplicate between the two files still fails.
  Rendered instances: `assertNoDuplicateStamps(document)`
  / `findDuplicateStamps(root?)` detect a repeated static stamp or (path,key)
  pair and name the value; they do NOT pierce shadow DOM/iframes — pass each
  root explicitly. They run INSIDE the page: a Playwright test cannot pass them
  to `page.evaluate` (the callback is serialized into the browser, where an
  imported helper is undefined — `ReferenceError`). The documented pattern is a
  self-contained `page.$$eval` that reads the values plus the DOM-free
  `findDuplicateStampValues(values)` in Node.
- Value format `pe1` (`STAMP_VALUE_PREFIX`): static `pe1.<path>`; dynamic
  `pe1.<path>@<len>:<key>` (`STAMP_KEY_SEPARATOR` = `@`, `<len>` = UTF-16 code
  units). One codec (`encodeStampValue`/`parseStampValue` in `/stamp`) serves
  the transform, the registry and the selectors — byte-identical values.
  `selectors.<path>` = exact static; `.exact(key)` = the stamped value;
  `.family()` = `[data-testid="pe1.<path>"], [data-testid^="pe1.<path>@"]`
  (only that family).
- `generate-registry --macro` emits `registry.generated.ts` with
  `ids.<path>` (`stampId("path")` static / `(key: string) => TestId<"path">`
  dynamic) and `selectors.<path>` (string / `{ exact, family }`), plus
  `testIdAttribute`. Deterministic; `check --macro` is read-only (exit 1 on
  drift). While `defineTestId` declarations still exist, macro mode refuses
  with `LEGACY_DECLARATION` — migrate to stamps (see README "Migration").
- The production GRAPH is audited, not only the text: a production module that
  imports the generated registry fails with `MACRO_REGISTRY_IMPORT`, and one
  that imports the package root, `/stamp` or the builders fails with
  `MACRO_RUNTIME_IMPORT` (the registry ships the codec and the path table; the
  CJS package entry ships the whole runtime). Runtime DYNAMIC imports count
  (`await import("@playwright-elements/testids/stamp")` is the same dependency,
  in its own chunk); `import type`, all-type-only named imports and
  `typeof import(...)` exist only for typing and are ignored.
  `/strippable` and `/selectors` are the only package runtime a production
  module may import. The audit matches the RESOLVED target, not the spelling: a
  `resolve.alias` entry (`'@stampRuntime' ->
  '@playwright-elements/testids/stamp'`) and an alias pointing straight into the
  installed package are both `MACRO_RUNTIME_IMPORT`, and the diagnostic names the
  alias and its target. A RegExp `find`
  (`{ find: /^@runtime$/, replacement: '@playwright-elements/testids/stamp' }`)
  has no text to search for, so such a rule makes every plain module interesting
  instead of being skipped. Resolution also covers what the source never spells:
  the FINISHED module graph (`getModuleIds`) is audited, and a package module in
  it that is not `/strippable`, `/selectors` or what those import (`attribute`)
  fails with `MACRO_RUNTIME_IMPORT` — which is how a virtual module another
  plugin resolves to the package runtime (`resolveId` returning
  `this.resolve('@playwright-elements/testids/stamp', …)`) is caught. A module
  belongs to the package by its MANIFEST NAME, not by its directory: a second
  copy installed from the same tarball under another alias
  (`npm install pe-copy@file:…tgz`, then `import … from 'pe-copy/stamp'`) is
  the same runtime in a different folder, and the diagnostic names that folder.
  The diagnostic names the importing module and the specifier that resolved
  there, read from its own import statement, because that is the line to
  change. A verbatim query copy is judged too: a `?raw`/`?url`/
  `?inline` import of a module carrying test metadata fails a stripping build
  with `UNANALYZED_MODULE` at the IMPORT site — the macro callee is an ambient
  global, so a CALL to `testIdProps(...)` is the marker, while a visible label
  spelling `Example testIdProps(example)` is a JSX text node and a `?raw` copy of
  a marker-free module keeps Vite's semantics. A `?raw` copy of a module OUTSIDE
  the Vite root (`root: 'app'` reading `../shared/Stamped.tsx?raw`) is the same
  leak and is refused the same way: Vite bundles what it reads, and the root is
  not the boundary of the artifact. The plugin option
  `registry` (default `src/testIds/registry.generated.ts`) names the generated
  file: it is excluded from the legacy scan and is the path the audit matches.
- Legacy `defineTestId`/`defineTestIdScope` in any scanned source fails BOTH
  lanes with `LEGACY_DECLARATION` (the CLI's verdict, same message) — the
  transformer and the generator no longer disagree. Test files (`.spec.` /
  `.test.`) are excluded from the scan, exactly like the CLI.
- A callee's parameter summary reads TRUTHINESS as a read, not as a handoff:
  `if (obj) obj.title = …`, `obj ? … : …`, `!obj`, `typeof obj`, `void obj` and
  `obj && …` inspect the value and hand it nowhere, so a helper written behind an
  optional-parameter guard stays provable. The exemption belongs to the
  POSITION, not to the operator: `const target = input || {}` evaluates to
  `input` and then writes through it, so a logical value that is STORED is a
  handoff. Passing the parameter on (`return o`, `x = o`, `{ o }`, `[o]`,
  `o === y`, an unresolved call) is still a handoff.
- The forwarding helper is FORCED to the lane's verdict in both modes
  (`omitTestIdAttribute(rest)` → `omitTestIdAttribute(rest, void 0, true)` while
  stripping, `..., false` in the E2E lane), in TSX and in plain `.ts` modules
  alike: the runtime default reads `process.env`, which a browser bundle never
  has, so the flag alone forwarded the attribute it exists to remove. The call
  is matched by BINDING (symbol via the program's checker), never by the
  imported alias text, so a parameter that spells `forward` is left alone; a
  script module outside every tsconfig is left as written (its spreads are
  refused as opaque, so nothing unproven ships). Only the ONE-argument form is the verified spread; a
  call with an explicit attribute or strip argument is not rewritten and is
  `UNSAFE_SPREAD` on a DOM element. Nested calls are pinned at every level by
  inserting after each argument list, so the edits never overlap. The attribute
  argument is emitted as `void 0` / a fold-proof reduction so no minifier
  re-creates the literal the artifact scan refuses. Import it from
  `@playwright-elements/testids/strippable` in macro mode.
- Artifact residue is decided on the AST: a surviving `testIdProps(...)` CALL
  fails (`UNSTRIPPED_MACRO`); a visible label that spells `testIdProps(example)`
  and a `?raw` copy of a source file are data and pass.
- Legacy API published before macro mode is unchanged (builder helpers,
  `defineTestId`/`defineTestIdScope`, non-`--macro` CLI, `strip: 'strict'`).
- Programs: the adapter analyzes each referenced tsconfig with its OWN program
  and uses that program's checker for every module it transforms, exactly like
  the CLI. A key typed through an alias (`@domain` → `RowKey`) is therefore
  checked against the subproject that owns the file, never against merged root
  options (fixture `macro-subprojects`: the root maps `@domain` to `number`, the
  app to `string`).
- Options the macro lane cannot honour are refused, not ignored: `--attribute`
  other than `data-testid` with `--macro` exits 2 (`ARGUMENTS`), and
  `testIdsPlugin({ macro: true, attribute: 'data-pw' })` throws — the reserved
  stamp has no attribute argument, so the registry, the E2E lane and the
  selectors could not agree. `--no-selectors` IS honoured in macro mode (no
  `selectors` export, no selector imports). Legacy (non-macro) generation keeps
  custom attributes.
- Verified environments: Vite 8.4.1 + @vitejs/plugin-react 6.3.1 + React 19.3.1 +
  TS 6.0.3, Node 22/24, Chromium. `tsc` alone does not install the plugin —
  gate CI on a real `vite build` of the entry point.

## 3. Emission & runtime flags

- `testIdProps(id, attr?)` → `{ [attr]: id }`, or frozen `{}` when stripped —
  the attribute is absent from the DOM, not empty. `testIdValue(id)` → `id` or
  `undefined` (Angular/Vue binding).
- `omitTestIdAttribute(props, attribute?, strip?)` → the verified forwarding
  helper for DOM elements: `props` unchanged when test IDs are enabled (E2E
  lane); a shallow copy without the reserved attribute, compared
  CASE-INSENSITIVELY (HTML lowercases attribute names, so `DATA-TESTID` counts),
  when stripping. The copy is over own enumerable keys (`Reflect.ownKeys`), so a
  symbol key and an own `__proto__` key survive it exactly as they survive the
  E2E lane's untouched object. The copy reads EVERY own enumerable value (the reserved one
  included) before it filters, so a getter's side effect runs in BOTH lanes — a
  copy that skipped the reserved getter made the same component render
  different text in the two builds. Spread the ONE-argument form on a DOM
  element (`{...omitTestIdAttribute(rest)}`); the strict adapter recognizes the
  call by symbol and forces the strip in production builds. An explicit
  attribute or strip argument is the caller's own decision, is not rewritten and
  is `UNSAFE_SPREAD` there. Prop order, getters, `ref`, handlers, ARIA
  preserved.
- `TEST_IDS_ENABLED` decision (build-time foldable, one module constant):
  `PE_TESTIDS=on` → emit even in production builds (E2E lane);
  `PE_TESTIDS=off` → strip in ANY mode (incl. dev);
  otherwise `NODE_ENV !== 'production'` → emit. Selectors NEVER strip (they read).
- Custom attribute: `testIdProps(id, 'data-pw')` in JSX +
  `use: { testIdAttribute: 'data-pw' }` in Playwright config + `--attribute data-pw`
  for the CLI + `attribute: 'data-pw'` for the Vite plugin. The attribute choice
  never changes ID values or brands.

## 4. CLI — `generate-registry` (scriptable bin)

```bash
npx generate-registry                     # == generate; scans nearest tsconfig (fallback: src/)
npx generate-registry check               # read-only CI gate; creates nothing
npx generate-registry --project packages/app/tsconfig.json --out packages/app/src/reg.ts
npx generate-registry --attribute data-pw --no-selectors
npx generate-registry migrate --from src/testIds/index.ts   # legacy ids registry -> JSON declarations (stdout)
npx generate-registry discover            # JSX inventory (stdout: JSON)
npx generate-registry --macro             # macro mode: scan testIdProps JSX stamps in TSX (see §2b)
npx generate-registry check --macro       # read-only CI gate for the macro registry
npx generate-registry --format json       # machine-readable diagnostics
npx generate-registry --version           # prints package version
# npm scripts:
#   "scripts": { "testids": "generate-registry", "testids:check": "generate-registry check" }
```

- Default output: `src/testIds/registry.generated.ts`. Exclusions from the
  default scan: generated output, tests (`*.test.*`/`*.spec.*`), `*.d.ts`,
  node_modules, build artifacts. Monorepo: `--project <tsconfig>` per app;
  several apps in one DOM can share one aggregate scan. A solution-style root
  tsconfig (`"files": []` + `references`) is followed automatically — no
  explicit `--project` needed — and the flags may precede the command:
  `generate-registry --project tsconfig.json --out registry.ts` runs generate.
  Each referenced project is analyzed with its OWN resolution context (one
  ts.Program per project, references given as `./app` or `./app/tsconfig.json`
  both work, nested references are followed), so two subprojects may map the
  same alias (`@kit`) to different modules without the reference order changing
  the result; a declarations file shared by several projects is counted once,
  and two independent declarations of one ID still fail with `DUPLICATE_PATH`.
- generate/check keep stdout EMPTY on success; diagnostics go to stderr.
  Exit codes: `0` success · `1` check drift/missing (`OUT_OF_DATE`) · `2`
  arguments/declarations/incomplete migration, and any project file the
  compiler cannot read or parse (`TSCONFIG`) · `3` I/O or lock.
- `migrate --from <file>`: parses ONLY that file (its own noResolve program), so
  syntax errors in unrelated project sources never block it. It parses a legacy
  `export const ids = {...} as const`
  via AST WITHOUT executing it — `sid` (multi-arg join), `factory` +
  `aliasPrefixes` → directed aliases, `bareFactory`, local `ns<K>()`,
  `unsafeId('literal')` (kept as externally-owned static with a note),
  comments → `note`, `<string>` → `kindMode: 'generic'`, `'string'` →
  `kind: 'string'`, repeated kinds → `sharedKind`. Literal arguments are
  evaluated with the PUBLIC builder's rules, not with a local join:
  `sid('market', '', 'label')` → `market-label` (empty parts drop), and an
  argument the builder would throw on (`sid('')`, empty first part) is reported
  as unsupported instead of guessed. A comment above a declaration is kept as
  `note` and never costs it its `aliasPrefixes`; pending aliases are resolved
  by dot path, so a moved or annotated declaration keeps its directed alias. Unsupported expressions →
  `MIGRATE_UNSUPPORTED`, result marked `incomplete: true`, exit 2, source file
  untouched. Values and prefixes that are empty, whitespace-only, or (factory)
  end in a hyphen are diagnosed the same way — exactly the records `generate`
  refuses — with coordinates. Syntax errors → `MIGRATE_SYNTAX`, exit 2.
- `discover`: JSX inventory with statuses `registered` (statically bound to a
  registry entry) | `candidate` (raw `data-testid` literal, literal `sid(...)`)
  | `missing` (interactive element/component without a recognized stamp) |
  `unresolved` (computed/unknown). Both inline forms resolve to a path -
  `defineTestId('a.b')` used as the ID and `defineTestId('a.b')(key)` - and so
  does a declaration reached through a barrel re-export. `unresolved` always
  carries the reason that names the shape: a computed raw attribute, a stamp for
  another attribute, `testIdProps()` without an ID, a registry path that is not
  in the generated module, or a builder call that does not match the entry type.
  Depth-limited tracing; `.map()`/React `key` never define an ID. No mass codemod
  in this version. Every candidate of one element is reported
  (`<button data-testid="first" {...testIdProps(sid('second'))} />` yields both
  `first` and `second`), while a byte-identical record from a file shared by two
  referenced subprojects is deduplicated.
- Safe write: output must stay inside the project root, never a symlink or
  hardlink to an input (`UNSAFE_OUTPUT`/`PATH_OUTSIDE_ROOT`), existing files
  need the generator ownership header (`UNOWNED_OUTPUT`), exclusive `.lock`
  (`OUTPUT_LOCKED`, exit 3), temp file in the same dir + atomic rename,
  unchanged content keeps bytes AND mtime, a failed run leaves the previous
  artifact intact. `check` is fully read-only (no file, dir, or lock).

### Generated module API (default `src/testIds/registry.generated.ts`)

```ts
import { ids, selectors, selectorScopes, testIdAttribute, keys } from './testIds/registry.generated';
ids.weather.hero('w1');                  // TestId<'weather.hero'> = 'weather-hero-w1'
selectors.weather.hero.exact('w1');      // '[data-testid="weather-hero-w1"]'
selectors.weather.hero.family();         // '[data-testid^="weather-hero-"]'  (factories only)
// static: exact() only; bare: exact(key) only
selectorScopes.weatherHeroLocation({ parentKey: 'w1' });  // { parent, target }
keys.crypto.sparkPoint('BTC', 42);       // 'v1s3:BTCn2:42'  (keyCodec entries)
testIdAttribute;                         // 'data-testid' or the --attribute value
```

Emission is deterministic (byte-identical across runs/order; UTF-8, LF,
trailing newline, escaped literals; no timestamps/absolute paths). Values in
the generated module match runtime `defineTestId` byte-for-byte (one shared
kebab normalization). Full package: pair `ids` with `$byTestId(...)` /
`$byTestIdPrefix(...)` and `.with({...})` in page objects.

### Scopes — `defineTestIdScope` (`/registry`)

```ts
import { defineTestIdScope } from '@playwright-elements/testids/registry';
export const weatherHeroLocation = defineTestIdScope({
  name: 'weatherHeroLocation', parent: 'weather.hero', target: 'weather.locationName',
  // parentMode / mode: 'exact' (default) | 'family' (family requires a factory)
});
```

The CLI validates scope names (unique), targets (exist), modes, and cycles
(`DUPLICATE_SCOPE`, `INVALID_SCOPE`, `SCOPE_CYCLE`) and emits `selectorScopes`.
In tests, narrow to the parent first, then query the target inside it.

## 5. Strict production builds — `@playwright-elements/testids/vite`

```ts
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { testIdsPlugin } from '@playwright-elements/testids/vite';

export default defineConfig({
  plugins: [testIdsPlugin({ strip: 'strict' }), react()],   // attribute: 'data-pw' optional
});
```

- Runs `enforce: 'pre'` (AST transform BEFORE JSX lowering) and analyzes the
  Vite module graph once with the TS checker. Helpers are recognized BY SYMBOL
  through the package's imports (aliases and re-export chains resolve; a local
  same-name helper or a shadowed local `ids` proves nothing).
- Validated against Vite 5.4.21 and 8.4.1, `@vitejs/plugin-react` 6.3.1, React
  19.3.1 and TypeScript 6.0.3 (pinned in `test/toolchain.ts`) on Node 22/24/26.
  Peers stay open (`vite >=5`, `typescript >=5`) — do not narrow them to the
  tested set.
- Removes in build mode: supported `testIdProps` JSX spreads and `testIdValue`
  attribute bindings, `defineTestId`/`defineTestIdScope` declarations, bindings
  that removed stamps alone read when their initializer is deletable, and the
  imports left unused — so the library, the registry module and the values leave
  the browser graph entirely. Preserves `onClick`, `key`, `ref`, ARIA, other
  spreads and their order, and unrelated module side effects. Flag priority
  matches the runtime emitter: `PE_TESTIDS=on` keeps attributes even in a
  production build (E2E lane), `PE_TESTIDS=off` strips even in dev, otherwise
  stripping applies to `vite build` only.
- **The narrow stamp contract.** A stamp is `{...testIdProps(id)}` (plus an
  optional attribute name equal to the configured `attribute`) or
  `attr={testIdValue(id)}`. The ID must be one of: a primitive literal; a
  `defineTestId`/`defineTestIdScope` declaration (imported under any name); a
  member of the generated registry (`ids.card.shell`, `keys.items.row`) or of a
  hand-written registry proven to be plain builder data; a factory call over
  one of those (`retryId(key)`, `ids.app.retry(key)`). A registry read must be
  a fully STATIC member path: `ids.app.root` is fine; a computed segment, a
  call, a dynamic index or an opaque alias anywhere on the path
  (`ids.app[pick()]`, `ids.app.retry(key())[0]`) fails with `SIDE_EFFECT` -
  the only call allowed is the factory call in the stamp's top position
  (`ids.app.retry(key)`). The codec of a factory is resolved by the LEAF
  segment (`ids.app.beta`), not by the first scheme found in the shared
  namespace.
  - A KEY inside a factory call must be a primitive literal or an
    already-initialized local binding / parameter of a primitive type
    (`string | number | boolean` or a literal union). The supported shape is
    `const key = row.id; <button {...testIdProps(ids.app.retry(key))}>`: the key
    computation stays in the code and runs in BOTH modes, in the same branch
    and order; only the stamp is removed in production.
  - Anything else inside the stamp — a property read (`ids.app.retry(row.id)`),
    a call (`ids.app.retry(normalize(row.id))`), a template, a conditional, an
    operator, a mutation, `new`, `await` — fails with `SIDE_EFFECT` and
    `file:line:col`. Advice: compute the key into a `const` before the element.
    TS wrappers (`as`, `satisfies`, parens, `!`) are transparent.
  - Key VALIDITY is enforced wherever it can be proven, so both lanes behave
    the same. A statically invalid literal key — `retryId('')`,
    `retryId('   ')`, a codec call with wrong arity or a wrongly typed segment —
    fails with `SIDE_EFFECT` before the stamp is removed. A `const`-bound
    literal key needs no further proof. Any other dynamic key must be provably
    initialized before the stamp reads it (a binding the enclosing call runs
    before its declaration fails — TDZ, also through a `const` alias of the
    call: `const launch = render; launch()`; positive controls: declare before
    the call, or pass the key as a parameter). A `string`-typed key — a `string` still admits `''`
    (`const key: string = document.documentElement.dataset.key ?? ''` passes TS
    and Vite but throws at runtime in the E2E lane) — needs a RECOGNIZABLE
    GUARD: an `if` before the stamp whose test checks emptiness
    whitespace-aware (`!key.trim()`, `key.trim() === ''`,
    `key.trim().length === 0`) and whose branch throws or returns. The guard
    must be UNCONDITIONAL (only blocks between the `if` and the stamp's
    container — a guard inside a branch that may not run does not count),
    must test the SAME SYMBOL the stamp reads (a shadowed binding or a
    different `let` alias proves nothing — guards match by symbol, through
    const-to-const chains only), and the checked binding must be IMMUTABLE:
    `const`, or a parameter that is never assigned in its function (a
    reassigned parameter or `let` ships an unguarded value). The guard is app
    code: it survives and runs in BOTH modes, so an invalid key throws in
    production too. A `keyCodec` `number` segment must be provably finite —
    `NaN` and `Infinity` are invalid segments: a literal is checked, a dynamic
    value needs a NEGATED `Number.isFinite(x)` guard (`if (!Number.isFinite(x))
    throw …`, or `=== false`) in the same unconditional position on the same
    immutable symbol — a POSITIVE `Number.isFinite(x)` guard throws on finite
    values and lets NaN through, so it is not a guard. Composite `keyCodec` keys keep the wire format; compute them
    outside the JSX. Public factories keep their runtime behavior.
  - A `defineTestId` / `defineTestIdScope` declaration is validated with the
    CLI grammar BEFORE it is removed: an option that runs code at module
    evaluation (`defineTestId('app.root', { note: note() })`) fails with
    `SIDE_EFFECT` and the declaration is KEPT, so its side effect runs in both
    modes. The options are NORMALIZED first, the way the CLI grammar sees them
    (computed keys with a static name like `{ ['value']: '' }`, spreads of
    const-bound objects like `{ ...options }`, any option order - `type` is
    read before `keyCodec` is checked), then the VALUES are validated
    (non-empty path/value/prefix, no trailing separator in `prefix`, `type` one
    of `static`/`factory`/`bare`, `keyCodec` only with a factory and a
    non-empty `string`/`number` tuple, scope name/parent/target non-empty): a
    statically invalid value such as
    `defineTestId('app.root', { value: '' })` fails with `SIDE_EFFECT` and the
    declaration is KEPT, so the runtime error it would throw runs in both
    modes (the CLI `generate` rejects it with exit 2; the strict build
    refuses independently of `generate`).
- **JSX spreads and forwarding.** A statically readable spread is checked key
  by key: an inline object literal (or a `const`-bound one) with a statically
  known key equal to the policed attribute — in any case — is `RAW_ATTRIBUTE`;
  so are a runtime-computed key (`let` keys count as computed), a `let`/`var`
  spread object, and a direct same-file write into a spread object after its
  declaration with a key not statically known to be safe. An OPAQUE spread
  (`{...props}`, a helper result, a member access, a conditional) is ALLOWED ON
  A COMPONENT: forwarding is legitimate, and the emitted artifacts are scanned
  for the attribute name instead (`RETAINED_ATTRIBUTE`), which is the net. On a
  DOM ELEMENT (a lowercase JSX tag) the boundary is explicit — an opaque spread
  there can carry the policed attribute under a runtime-computed key that no
  artifact scan can see (`['data','testid'].join(...)` passed through a
  component): only a statically readable object literal (checked key by key,
  NESTED spreads included — an opaque or rest spread nested inside the literal,
  `{...{ title: 'safe', ...attrs }}`, is `UNSAFE_SPREAD` too, and a key written
  into a rest object after its declaration is refused like a direct write) or a
  call to the VERIFIED helper `omitTestIdAttribute(props)` (recognized by
  symbol, through imports, aliases and re-exports) is allowed. A rest binding
  is refused outright on a DOM element: binding one exact-case key out
  (`const { 'data-testid': _t, ...rest } = props`) does NOT exclude other case
  variants — the HTML parser lowercases attribute names, so `DATA-TESTID`
  renders as the policed attribute. The helper strips the reserved key
  case-insensitively at runtime in production (the strict build rewrites the
  call to force the strip, because the runtime flag is not folded the same way
  by every bundler) and passes props through unchanged in the E2E lane, so
  `{...omitTestIdAttribute(rest)}` is the supported forwarding form — the
  ONE-argument call; an explicit attribute or strip argument is not rewritten,
  so it is refused there — and its stripping copy reads every own enumerable
  value before filtering, so a reserved-key getter runs in both lanes (fixtures
  `dom-spread-helper-uppercase`, `dom-spread-forward-control`,
  `helper-getter-parity`). The copy carries the object's OWN enumerable
  properties, symbol keys included (`Object.keys` reports none of them) and an
  own `__proto__` key as a plain property (`Object.defineProperty`, not
  `out[key] = …`, which would re-point the copy's prototype). An OPTIONAL call
  (`omitTestIdAttribute?.(props)`) is `UNSAFE_SPREAD`: the adapter never pins a
  call it does not rewrite. Prop order, getters, `ref`, handlers and ARIA are
  preserved. A write into a spread object after its declaration (directly, or
  through an alias of it, including `Reflect.set`/`defineProperty` with a key
  the analysis cannot read) is judged at the level of the key — the initial
  literal is not what renders. The strict lane does NOT refuse a CALL that
  receives the object statically: its published contract judges those shapes on
  the emitted artifact (`RETAINED_ATTRIBUTE`, which sees a spelled attribute
  name only), and a key composed at runtime therefore stays an open blocker
  there. Macro mode closes it (see §2b). Anything else on a DOM element fails
  with `UNSAFE_SPREAD` and `file:line:col`. For
  deliberate forwarding through a component, project the props. Do not rely on
  mutation-through-rest tricks: they are not analysed and predictably fail as
  `RAW_ATTRIBUTE` or `UNSAFE_SPREAD`.
  Attribute names and keys are compared as the DOM compares them
  (`DATA-TESTID` counts).
- **A strict guard proves the value it names.** Three shapes passed the proof
  and threw in the `PE_TESTIDS=on` lane while production rendered clean: a key
  reassigned through a destructuring pattern (`[key] = …`, `({ key } = …)`,
  `for (key of …)` — an assignment target is not always an identifier), a guard
  calling a local `Number` that shadows the global (`const Number = { isFinite:
  () => true }`), and a closure called through an object member
  (`holder.render()`) before the key is initialized. Each is `SIDE_EFFECT` in
  BOTH lanes now and the diagnostic names the broken proof; the global
  `Number.isFinite` guard (either polarity spelling) and a parameter nobody
  writes keep working. The call is matched to the FUNCTION the checker resolves,
  not to the name it is spelled with: `const holder = { run: render };
  holder.run()` (and `holder['run']()`, `const launch = render; launch()`, a
  member nested in another literal) is the closure and is refused before the
  key exists, while an independent method that happens to be called `render`
  (`const holder = { render() { return 'safe' } }; holder.render()`) is a
  different function and keeps both lanes green. The member is read AT THE CALL:
  `holder.render = render` decides what `holder.render()` runs (a member reached
  through another container, `state.holder.run()`, and a bound copy,
  `const run = holder.run.bind(holder)`, too), so the literal's arrow proves
  nothing once it is overwritten.
- **Registries and module evaluation.** A hand-written registry needs positive
  evidence: an object/array literal of statically named plain data or
  package-builder calls (`sid`/`factory`/`bareFactory`/`unsafeId`/`ns`/
  `defineTestId`) with at least one builder leaf; a module-level config object
  of plain data (`WHITELIST_DOMAINS`, `feedUrls`) is application data, not a
  registry. A generated registry is recognized by its ownership header.
  Removal is driven by deleted stamps, never by "no references": a declaration
  nothing reads stays, a shorthand `{ panel }` counts as a read, and in a Vite
  library build the entry's export table (`export const`, later `export {}`,
  `export {} from`, re-exports) is the public surface and is never removed. A
  binding whose initializer cannot be deleted (`const key = row.id`) is KEPT,
  so its computation — a getter read, a call, an exception — runs in both
  modes; a stamp-only binding that carries a test ID but cannot be deleted (a
  write inside the factory call) is refused with `SIDE_EFFECT` — split the
  computation from the ID (`fixtures/hoisted-write-side-effect`,
  `fixtures/hoisted-assignment-split`). When the last imported name of a
  module goes, the import degrades to `import './x';` so the module still
  evaluates — unless the module is this package, a generated registry, a
  package declaring `"sideEffects": false`, or a verified test module (only
  imports/exports of removable modules and `const` builder/plain-data
  declarations). The post-transform net reads positions, not names
  (`fixtures/dangling-member-name`).
- **Analysed set.** The walk starts at the real entries (rollup input, library
  entry, the module scripts of every HTML input — page-relative `src` resolves
  against the page, root-relative against the Vite root) and follows static
  imports, `import.meta.glob(...)` and template/concatenated `import()` with a
  static directory prefix. A file Vite never loads is not analysed. A special
  query import (`?raw`, `?url`, `?inline`, `?worker`) of a module carrying
  test-metadata markers — even alongside a normal import of the same file —
  fails as `UNANALYZED_MODULE` because the raw copy ships verbatim. The Vite root
  is not the boundary: a `?raw` import of a module OUTSIDE it (`root: 'app'`
  reading `../shared/Stamped.tsx?raw`) ships the same text and fails the same
  way, named relative to the root (`../shared/Stamped.tsx`). Neither is an
  installed package: `import shared from '@demo/shared-widget/Fixture.tsx?raw'`
  copies that dependency's source — stamp call and path included — into the
  bundle, so the audit reads the resolved file and reports the IMPORT that
  pulled it in (`src/App.tsx:1`, with `node_modules/@demo/shared-widget/
  Fixture.tsx?raw`). The same rule covers `public/`, which Vite copies into the
  output directory after the bundle hooks: a SOURCE file there (`.ts`, `.tsx`,
  `.js`, …) carrying test-ID markers fails as `UNANALYZED_MODULE` at
  `public/<file>`, while HTML/SVG there is judged for the attribute name
  (`RETAINED_ATTRIBUTE`). A marker-free `?raw` copy or public file keeps its
  Vite semantics. Markers are
  STRUCTURAL, not name-based: a package-helper NAME used beyond its binding -
  directly imported, aliased (`defineTestId as declare`), a namespace member
  call, or reached through SUPPORTED re-export chains (`export { defineTestId as
  make } from the package` in a barrel, then `import { make } from './barrel'`)
  or the root package subpaths (`playwright-elements/testids`,
  `playwright-elements`) - plus a generated-registry import, a JSX attribute
  with the policed name, or a string literal equal to the attribute /
  containing an HTML tag that carries it. A local function merely NAMED like a
  helper (`function factory() {}`) is not a marker. A `?raw` import of a SAFE module (no markers) keeps Vite's semantics
  and passes (`raw-safe-module`); a plain `?v=1` on a script `src` is cache
  busting. There is
  no `allow` list in 1.1.0: import the module normally, or drop the query.
- **FAILS the strict build (with `file:line:col`) on:** a raw attribute in JSX
  or HTML or a statically readable spread key naming it (`RAW_ATTRIBUTE`);
  wrong stamp argument count or attribute mismatch (`UNSAFE_STAMP`); an opaque
  spread directly on a DOM element (`UNSAFE_SPREAD`);
  side-effecting stamp argument or an un-deletable stamp-only ID binding
  (`SIDE_EFFECT`); a test ID read outside a stamp (`TESTID_IN_BUSINESS_CODE`);
  a removed name still read (`DANGLING_REFERENCE`); the attribute name or a
  planned-removal test ID in an emitted chunk (`RETAINED_ATTRIBUTE` /
  `RETAINED_TEST_ID`; `verify: 'off'` opts out of the value scan for your own
  colliding literal). The value scan is collision-aware (`className="app-root"`
  beside a test ID `app.root` is not residue); the attribute name is refused
  unconditionally.
- **HTML and artifacts.** The HTML entry is read as HTML: names are
  case-insensitive and count only in the name position (`title="data-testid is
  reserved"` is a value; a comment or a text node is not an attribute); names
  are NOT entity-decoded (browsers keep `data-test&#105;d` literal), VALUES are
  (`/extra/side&period;ts` loads `/extra/side.ts`), and a plain relative script
  `src` (`src="extra/side.ts"`) resolves from the HTML page; the raw-text elements (`textarea`, `title`, `style`,
  `script`, `xmp`, `iframe`, `noembed`, `noframes`, `plaintext`) are text
  while `<noscript>` IS scanned (scripting disabled parses it as DOM); SVG and
  MathML switch the parser mode. Failures report `index.html:line:col`; HTML
  and SVG files under `public/` (symlinks included) are scanned as sources
  (`public/…:line:col`, skipped when `build.copyPublicDir: false`). The FINAL
  HTML asset is scanned in memory in `generateBundle` (`order: 'post'`, after
  every `transformIndexHtml` hook ran — even with `build.write: false`);
  `closeBundle` re-scans every captured bundle (all rollup outputs; on
  rollup/Vite 5.4.21 also the returned `output`); `writeBundle` scans every
  emitted file on disk on both engines. API boundary: on rolldown-vite (Vite 8)
  with `build.write: false` a later `generateBundle` hook mutates its own
  bundle copy, which reaches the returned `output` but is invisible to earlier
  plugins — a programmatic consumer verifies the returned `output` itself:

  ```ts
  const hasTestIdAttr = (html: string): boolean => {
    // Raw-text elements hold text, never markup: a tag spelled inside
    // <textarea>/<title>/<style>/<script>/<xmp>/<iframe>/<noembed>/<noframes> is not
    // an attribute use; <noscript> IS scanned (scripting disabled parses it as
    // DOM); <plaintext> has no close tag, the rest is text.
    const rawText = /^(textarea|title|style|script|xmp|iframe|noembed|noframes)$/i;
    for (let i = html.indexOf('<'); i !== -1; i = html.indexOf('<', i + 1)) {
      if (html.startsWith('<!--', i)) { const e = html.indexOf('-->', i + 4); if (e === -1) return false; i = e + 2; continue; }
      if (!/[a-zA-Z]/.test(html[i + 1] ?? '')) continue;
      let quote = ''; let end = i + 1;
      for (; end < html.length; end++) {
        const ch = html[end];
        if (quote) { if (ch === quote) quote = ''; }
        else if (ch === '"' || ch === "'") quote = ch;
        else if (ch === '>') break;
      }
      const tag = html.slice(i + 1, end);
      const name = /^[a-zA-Z][^\s/>]*/.exec(tag)?.[0] ?? '';
      const inner = tag.slice(name.length);
      for (const attr of inner.matchAll(/([^\s=/>]+)(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]*))?/g))
        if (attr[1].toLowerCase() === 'data-testid') return true;
      const lower = name.toLowerCase();
      if (lower === 'plaintext') return false;
      if (rawText.test(name)) {
        // The close must be a REAL `</name>`: `</textarea-preview>` is a different tag.
        const hay = html.toLowerCase();
        let c = hay.indexOf(`</${lower}`, end + 1);
        while (c !== -1 && !/[\s/>]/.test(hay[c + 2 + lower.length] ?? '')) c = hay.indexOf(`</${lower}`, c + 1);
        if (c === -1) return false;
        i = c - 1; continue;
      }
      i = end;
    }
    return false;
  };
  const out = await build({ build: { write: false } });
  for (const o of Array.isArray(out) ? out : [out]) {
    if (!('output' in o)) continue;
    for (const chunk of o.output) {
      const text = 'code' in chunk ? chunk.code : 'source' in chunk ? String(chunk.source) : '';
      if (/\.html?$/i.test(chunk.fileName ?? '') && hasTestIdAttr(text)) throw new Error(`test attribute reached ${chunk.fileName}`);
    }
  }
  ```

  Source maps never return removed text: `sourcesContent` nulled, `names`
  cleared, mapping name indexes rewritten so the map stays decodable — external
  `.map` assets (string OR binary `Uint8Array` sources, e.g. a late hook writing
  `new TextEncoder().encode(JSON.stringify(map))`) and inline
  `sourceMappingURL` payloads alike (decoded, cleaned, re-encoded), in
  `generateBundle`, `writeBundle` (on disk) and `closeBundle`.
  An inline module script joins the graph with its static imports; a chunk
  string literal that writes a tag carrying the attribute to an HTML SINK
  (`innerHTML`/`outerHTML`, `insertAdjacentHTML`, `document.write`) is refused
  (`RETAINED_ATTRIBUTE`) — including a literal reached through a local `const`
  binding in the same module (`const markup = '<p data-testid="…">…';
  el.insertAdjacentHTML('beforeend', markup)`), in inline module scripts and
  in analysed sources alike — a TEXT sink (`textContent`) renders the string as
  text and passes (`html-inline-module-textcontent-string` vs
  `html-inline-module-html-string`). Artifact contract: production HTML/JS/CSS/lazy chunks
  contain no test DOM attributes, values, prefixes, registry keys, scope
  metadata, or generated module content. Prove it with unique control IDs in a
  bundle scan — a green typecheck or a grep for one string is not proof.
- **Integration requirement: the attribute is not application state.** A strict
  production build serves no test attributes, so application code must never
  read one. An animation keyed by `element.dataset.testid`, a persisted
  `data-testid`, or a stored selector behaves differently in the E2E lane
  (`PE_TESTIDS=on` keeps the attribute) and in production (it is gone) — the
  same code with two behaviours, and the production one is the bug. Key by an
  identifier the application owns (`data-card-id`, a store key, a row id) and
  let the attribute stay a test hook. A product that compares the stamped
  attribute (Info Board's board FLIP read `getAttribute('data-testid')`) must
  pass a stable `data-card-id` from the card shell and read that instead — the
  library cannot fix it, the attribute is genuinely gone from production.
  Fixtures: `fixtures/dom-attribute-not-a-business-key`,
  `fixtures/flip-drag-card-keys` with `test/flip-drag.spec.ts` (a real drag in
  Chromium in both lanes: identical keys, zero attributes in production,
  expected stamps in the E2E lane, `a b c` → `b a c`).
- DOM-only mode (default, no plugin) remains for other bundlers/frameworks.
  webpack/Babel adapter is a future addition — do not claim it works.
- Tests: `test/macro-round8.spec.ts` … `test/macro-round14.spec.ts` (each
  round's reproductions repeated from a freshly packed tarball: the CLI exit
  codes, both build lanes, artifact text and the real Chromium DOM),
  `test/vite-prove.spec.ts` (the proof rules), `test/vite-transform.spec.ts`
  (through the adapter), `test/vite-plugin.spec.ts`, `test/vite-hooks.spec.ts`,
  `test/vite-analysis.spec.ts`, `test/vite-collect.spec.ts`,
  `test/vite-html-final.spec.ts` (both engines), and the `test/strict-lanes.spec.ts`
  fixtures (prod vs `PE_TESTIDS=on` parity in Chromium).

## 6. Diagnostics catalog (all carry `file:line:col`; `--format json` for machines)

| Code | Meaning | Fix |
| --- | --- | --- |
| `DUPLICATE_PATH` | same path declared twice | keep one declaration; share via import |
| `DUPLICATE_KIND` | brand reused without `sharedKind` on all entries | add `sharedKind: true` to each, or change kind |
| `DUPLICATE_VALUE` | same static DOM value in two entries | change value; same-name fields under different roots are scoped in DOM |
| `LEAF_AND_GROUP` | a path is both an ID and a group | restructure paths |
| `PREFIX_COLLISION` | factory `prefix+'-'` matches another entry, including a declared `keySamples` value | rename, or add directed `aliases` with `reason` on both sides for equal prefixes |
| `INVALID_ALIAS` | alias target missing/not overlapping/duplicate | point at a real overlapping entry |
| `KEY_COLLISION` / `INVALID_KEY` | key sample serializes to a used value / a sample segment does not match its `keyCodec` type | fix samples or the codec (arity and the codec's presence are checked at the declaration, as `DECLARATION_TYPE`) |
| `DUPLICATE_SCOPE` / `INVALID_SCOPE` / `SCOPE_CYCLE` | scope name/target/mode/cycle invalid | fix the scope declaration |
| `OUT_OF_DATE` (exit 1) | check found drift/missing artifact | run `generate` and commit the result |
| `UNOWNED_OUTPUT` / `UNSAFE_OUTPUT` / `PATH_OUTSIDE_ROOT` | unsafe output path | choose a fresh path inside the project |
| `OUTPUT_LOCKED` (exit 3) | another run holds the lock | check the lock owner before removing a stale lock |
| `TYPESCRIPT_MISSING` (exit 2) | compiler API unavailable | `npm i -D typescript` |
| `RAW_ATTRIBUTE` / `UNSAFE_STAMP` / `SIDE_EFFECT` / `TESTID_IN_BUSINESS_CODE` / `DANGLING_REFERENCE` | strict build violations | use the supported stamp form, hoist the key into a `const`, add a recognizable guard for dynamic string keys, keep IDs out of business logic |
| `UNSAFE_SPREAD` | an opaque spread directly on a DOM element (not a literal, not a rest binding) can carry the attribute under a runtime-computed key | enumerate the props (`{...{ id: props.id }}`), project them (`const { id, ...rest } = props; {...rest}`), or forward through a component |
| `RETAINED_ATTRIBUTE` | the policed attribute name reaches an emitted chunk, the HTML entry, a `public/` file, an inline script writing HTML, or a static `__html` string in React `dangerouslySetInnerHTML` | replace the raw attribute / statically readable spread key; an opaque spread that really carries it at runtime must be projected or forwarded via `omitTestIdAttribute`; render `dangerouslySetInnerHTML` content as JSX instead |
| `RETAINED_TEST_ID` | a test ID the analysis planned to remove still appears (quoted) in an emitted chunk | find the module that kept it, or set `verify: 'off'` if the literal is your own data |
| `UNANALYZED_MODULE` | the bundle carries a module the analysis could not read — a query import (`?raw`/`?url`/…) of a module with test-metadata markers (an app file, a sibling directory, an INSTALLED dependency), a source file with those markers sitting in `public/` (Vite copies it verbatim), or an import injected by another build step | import the module normally, or drop the query; a `?raw` of a marker-free module is fine, and a public file must not declare a stamp |
| `DECLARATION_PATH` / `DECLARATION_GRAMMAR` / `DECLARATION_TYPE` / `UNKNOWN_OPTION` / `DUPLICATE_OPTION` | declaration grammar violation | use literal options only |
| `MACRO_ALIAS` / `MACRO_SHADOWED` / `MACRO_CALL_POSITION` | the reserved `testIdProps` name aliased, bound or called outside a JSX spread | call it directly: `{...testIdProps("path"[, key])}` on a DOM element |
| `MACRO_NON_DOM` / `MACRO_MULTIPLE` / `MACRO_NOT_LAST` | stamp on a component, several stamps, or a spread after the stamp | one stamp per DOM element, last spread |
| `MACRO_NO_ARGUMENTS` / `MACRO_TOO_MANY_ARGUMENTS` / `MACRO_PATH_NOT_LITERAL` / `MACRO_INVALID_PATH` | bad stamp arguments | string-literal path obeying the grammar, ≤2 args |
| `MACRO_KEY_FORM` / `MACRO_KEY_BINDING` / `MACRO_KEY_TYPE` / `MACRO_ANALYSIS` | key not a checker-verified string parameter/local const | compute the key into a `const` before the element |
| `LEGACY_DECLARATION` | `defineTestId` declarations found in macro mode | migrate to JSX stamps |
| `UNSTRIPPED_MACRO` | a `testIdProps(...)` call survived into a production artifact | import the module normally (no `?raw`/`?url`) |

## 7. CI integration (recommended)

```yaml
# GitHub Actions
- run: npm run build
- run: npx generate-registry check        # exit 1 blocks the PR on registry drift
```

```json
{ "scripts": { "testids": "generate-registry", "testids:check": "generate-registry check" } }
```

Pre-commit: plain `check` reads the working tree; for partial staging use a
full index snapshot or rely on CI at the commit.

## 8. Testing your own usage

- Runtime values: `defineTestId('weather.retry', { type: 'factory' })('w1') === 'weather-retry-w1'`;
  generated `ids.weather.retry('w1')` is byte-identical.
- Selectors work without Playwright: `testIdSelector(ids.weather.hero('w1'))`.
  Selector strings escape CSS-special bytes (`\`, `"`) and control characters
  (U+0001–U+001F, U+007F as `\XX ` hex escapes), so an ID containing a newline
  still produces a selector every engine parses; the ID value itself is never
  changed. U+0000 is the exception: it has no CSS spelling (`\00` decodes to
  U+FFFD), so every selector builder THROWS on a value containing NUL instead of
  emitting a selector that matches the wrong element.
- DOM: `page.getByTestId(...)` (or `use.testIdAttribute`) in e2e; production
  strict build → attribute absent; `PE_TESTIDS=on` production → present.
- Type safety: `TestId<'weather.hero'>` rejects `TestId<'weather.retry'>` and
  plain strings at compile time; the brand is structural, so two copies of
  compatible package versions interoperate.
