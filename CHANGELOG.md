# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [Unreleased] — `@playwright-elements/testids` 1.1.0 next RC

### Changed

- **Macro mode proves a DOM spread by SHAPE, not by tracing a runtime value.**
  Only three forms are accepted for a non-stamp spread on a DOM element: an
  inline object literal with statically known keys, a module-private local `const`
  bound to such a literal whose every other use is a spread (or a plain primitive
  member read), and `{...omitTestIdAttribute(props)}`. Everything else is
  `UNSAFE_SPREAD` with `file:line:col` and both migrations in the message.
  The RC2 analysis modelled tuple width, destructuring defaults, getter order,
  rest offsets and writes inside foreign calls to decide the same question; six
  of those shapes shipped the attribute into a production DOM while the CLI and
  both builds exited 0, and one of them refused a valid build. A shape outside
  the three above is now a build failure with a one-line fix.
- **The const has to stay inside its module, and the member read has to be a
  plain one.** `export const props = {…}` and `export { props }` are refused:
  the uses in the declaring file still look clean while an importer writes the
  object (`props[key] = 'exported-props'`). A primitive member read counts only
  when it names an ORDINARY property at a key this file spells, from a position
  that does not write: a getter or a method in the literal, `props[key]`, and the
  write positions `props[key]++`, `props[key] += 1`, `for (props[key] of …)` are
  all `UNSAFE_SPREAD` (an `index signature` made each of them look like a
  harmless `number`/`string` read).
- **`RAW_ATTRIBUTE` is unchanged for an explicitly given reserved key** in any
  case spelling: a JSX attribute, a literal key, a computed key whose name cannot
  be read, and a static write (`props['data-testid'] = 'x'`).

### Fixed

- **Strict lane: the value a call runs is the value the binding HOLDS.** A member
  is the value its literal spells only while no reachable write replaces it, and
  a write through an alias of the receiver (`const alias = holder;
  alias.run = render; holder.run()`) is that same write. A `let`/`var` binding
  some assignment replaces is not its initializer either (`let launch = () =>
  <h1>Safe</h1>; launch = render; launch()`), so production refuses instead of
  shipping a page whose E2E lane throws `Cannot access … before initialization`.
- **A write inside a function nothing can call does not change the receiver.**
  The published RC1 shape
  `const holder = { run: () => <h1>Safe</h1> }; function unused() { holder.run =
  render } const view = holder.run(); const key = 'w1'; return
  <main>{view}{render()}</main>` builds in both lanes again and keeps its
  `app-retry-w1` stamp. An intermediate RC2 candidate refused it; that narrowing
  is reverted, because the write never runs and the call order stays provable.
  A write in a function this file CALLS (or references), at the top level, or in
  a conditional still makes the target unprovable - the migration is the same
  parameter form.

### Migration (RC2 candidate → this release)

Every row keeps the business props, effects and their order; only the spread
changes. `omitTestIdAttribute` already covers the read order, getters, symbols
and an own `__proto__`.

| RC2 shape | Explicit form |
| --- | --- |
| `decorate(...args, props)` (tuple width and offsets) | `{...omitTestIdAttribute(props)}` |
| `const { attrs = props } = source` | `{...omitTestIdAttribute(props)}` |
| `holder.attrs[key] = …` through a getter or a container | `{...omitTestIdAttribute(props)}` |
| `const holder = { props }` before the spread | `{...omitTestIdAttribute(props)}` |
| `props.attrs[key] = …` (object-valued member) | `{...{ attrs: props.attrs }}` or the helper |
| a class field, a loop binding, a parameter, a `let` | the helper, or enumerate the fields |
| `props.title = …` then `{...props}` | the helper (the write itself stays) |
| `export const props = {…}` / `export { props }` | the helper, or keep the object module-private and pass the fields in |
| `props.title` through a getter, a method, a runtime key or a write position | the helper |
| strict: a key captured from an outer scope | pass it as a parameter: `function render(key: string)`, called as `render(key)` |
| strict: a member or a `let` some reachable write replaces | the helper is not enough - pass the prepared key as a parameter |

---

## [1.21.0] - 2026-12-03

The framework package now ships the `@playwright-elements/testids` 1.1.0 API.
`playwright-elements` declares `^1.1.0-rc2` in this release; the range moves to
`^1.1.0` when the standalone package leaves the candidate stage.

### Added

- **`playwright-elements/testIds/registry`**: `defineTestIdScope`,
  `isTestIdScope` and the scope types (`TestIdScope`, `TestIdScopeInput`,
  `TestIdScopeMode`, `TestIdScopePath`), mirroring
  `@playwright-elements/testids/registry`. The `generate-registry` CLI validates
  the same declarations and emits `selectorScopes`.
- **`defineTestId` and `testIdPathToValue`** on both framework entries
  (`playwright-elements` and `playwright-elements/testids`), with the declaration
  types `TestIdEntryType`, `TestIdKeySegmentType`, `TestIdKeySample`,
  `TestIdAliasDeclaration`, `DefineTestIdCommonOptions`,
  `DefineTestIdKindOptions`, `DefineTestIdStaticOptions`,
  `DefineTestIdFactoryOptions` and `DefineTestIdBareOptions`.

### Changed

- **`@playwright-elements/testids`** moved from `^1.0.0` to `^1.1.0-rc2`. The
  legacy builders (`sid`, `factory`, `bareFactory`, `ns`, `unsafeId`,
  `testIdProps`, `testIdValue`) and their selectors are unchanged: the brand is
  structural, so IDs built by either version interoperate.

---

## [1.1.0-rc2] - 2026-12-03 — `@playwright-elements/testids` 1.1.0 second release candidate

Second candidate. It closes defect classes that a green build did not catch, and
it states the strict build's boundary explicitly. Note the behaviour changes
relative to `1.1.0-rc1`: a strict build that passed there can fail here on
purpose. The migration block at the end says what to adjust.

### Fixed

- **A spread is judged at its use, not at its initial literal.** A write into a
  spread object after its declaration — directly, through an alias, `delete`,
  `Object.assign` or a `Reflect` mutator — is refused at the level of the key in
  both lanes (it shipped `data-testid="via-alias"` from a build that exited 0),
  and a TSX module Vite really bundles outside the tsconfig gets the same spread
  verdict instead of returning before it. A `for-of` key in the iterable header
  is `MACRO_KEY_BINDING`: the right-hand side runs before the binding exists.
- **Every route the object takes into a call is judged, by binding.** A spread
  object mutated through a callee was followed only at the FIRST argument and
  only as a bare name, so four shapes shipped `data-testid` from a build that
  exited 0: the same object in a second position (`decorate(props, props, key)`),
  a tuple spread (`decorate(...args)` with `const args = [props, key] as const`),
  a container that stores it (`const holder = { props }; holder.props[key] = …`)
  and a method writing its own receiver (`update() { Reflect.set(this, key, …) }`).
  All positions, tuple indices, container members and `this` are judged now, and
  an import/member path the analysis cannot enumerate is refused instead of
  assumed safe. The same pass stopped matching bindings by NAME: a local `const
  props` in another function is a different object, so a write to it no longer
  refuses a provable spread.
- **The position model counts every preceding argument.** The tuple spread was
  numbered from zero, so `decorate(false, ...args)` with
  `const args = [props, key] as const` handed `props` to parameter 1 while the
  verdict was read at parameter 0: the flag was judged, the object was written,
  and production rendered `data-testid="prefixed-tuple"` from a build that
  exited 0. Positions are now counted left to right with every preceding
  argument accounted for (an argument after a spread of unknowable length is
  refused), a container is followed at ANY depth
  (`const holder = { inner: { props } }; holder.inner.props[key] = …`), an alias
  bound by ASSIGNMENT is the same object (`let alias: typeof props;
  alias = props`), and an optional call (`decorate?.(props, key)`,
  `props.update?.(key)`, `inner?.(first)`) is judged exactly like the plain form.
- **A second installed copy of the package is the same runtime.** `npm install
  pe-copy@file:…tgz` installs a physically different copy of the package under a
  folder that is not its name; both copies declare
  `name: "@playwright-elements/testids"`. The production audit recognized only
  the copy the plugin was loaded from, so `import { stampId } from
  'pe-copy/stamp'` built with exit 0 and rendered `pe1.*`. A module now belongs
  to the package by its MANIFEST NAME, in every installed copy, and the
  diagnostic names the copy that shipped.
- **A `?raw` copy of a module outside the Vite root ships the stamp source.**
  The verbatim audit skipped every module whose path left the root, so an app at
  `root: 'app'` reading `../shared/Stamped.tsx?raw` shipped the source of
  `<b {...testIdProps('review.sharedSecret')}>` with exit 0. Vite bundles what
  it reads; the root is not the boundary of the artifact, and the diagnostic
  names the shared file and the import that pulled it in.
- **A cyclic container no longer crashes the analysis.** A container that stores
  itself (`const holder = { props }; holder.self = holder`) made the reference
  model chase its own member map until the stack ran out: `generate --macro`,
  `check --macro` and BOTH builds died with `RangeError: Maximum call stack size
  exceeded` on a project that built on the previous candidate. Every comparison
  over the shape is cycle-safe now (a pair already under comparison is assumed
  equal, which is what "the model already says this" means for a cycle), so the
  analysis terminates: a cycle that never writes the object stays provable, and
  a write reached through it (`(holder.self as typeof holder).props[key] = …`)
  is refused with coordinates.
- **The reference model follows every branch and every member.** Three routes
  still shipped `data-testid` from a build that exited 0: the SECOND branch of a
  conditional container (`left ? { first: props } : { second: props }` kept
  `first`, so a write through `second` missed the object; `??`, `||` and `&&`
  pick one of two values the same way), a member named at runtime
  (`const holder = { [slot]: props }` dropped out of the model, so
  `holder[slot][key] = …` wrote unseen) and a member ASSIGNED a container
  (`holder.inner.props = props` was recorded only when the base was a bare
  name). Branches are unioned, an unnamed member makes the container one of
  unknowable shape, and an assigned member is recorded at any depth — while
  reads, statically named ordinary writes and a same-name object of another
  binding stay provable.
- **The raw audit covers installed dependencies and `public/`.** A `?raw` import
  of a file inside an installed package
  (`import shared from '@demo/shared-widget/Fixture.tsx?raw'`) skipped every
  path under `node_modules`, and a source file in `public/` was not scanned at
  all — both shipped a stamp call and its path in a bundle that exited 0. The
  audit reads the file the query really resolved to (through the package's own
  `exports`) and reports the import that pulled it in, and `public/` source
  files are judged by their test-ID markers while HTML/SVG there keep the
  attribute scan. Marker-free `?raw` copies and public files keep Vite's
  semantics.
- **The spread object survives an alias, a default, an assignment pattern, a
  getter and a rewritten tuple.** Six routes still shipped `data-testid` from a
  build that exited 0: a second name bound to the container (`const alias =
  holder; alias.attrs = props; holder.attrs[key] = …` - the alias got a COPY of
  the member map, so the write landed on the copy), an object pattern's DEFAULT
  (`const { attrs = props } = source` bound only the member, never the default
  that really runs), an ASSIGNMENT pattern (`({ props: target } = { props })`
  was not a binding at all), a GETTER (`{ get attrs() { return props } }` read
  as an opaque member), a TUPLE member written after the literal
  (`const args: [string, Record<string, string>?] = [key]; args[1] = props;
  decorate(...args)` counted the initializer's one element, not the tuple's
  two positions) and an ARRAY REST (`const [first, ...tail] = [{ greeting:
  'Before' }, props]` re-indexed the window onto the prefix it leaves behind,
  so `tail[0]` pointed at the greeting). Every one is `UNSAFE_SPREAD` with
  coordinates in `generate`, `check` and both build lanes now.
- **A rest object that already lost the spread object is no longer refused.**
  The mirror image of the same rule: `const { props: extracted, ...rest } =
  holder` kept `props` inside `rest`, so `rest.dictionary[key] = 'After'` (and
  `update(rest)` writing through the parameter) refused a valid build with
  `UNSAFE_SPREAD` in both lanes. An object rest now drops the members the
  pattern picks, and an array rest drops its prefix - the two shapes that made
  `dictionaries[locale][token] = 'After'` a defect in the previous candidate.
- **A helper's truthiness test is a read, not a handoff.** The parameter summary
  treated `if (obj)` as passing the object on, so a callee that only writes a
  key it spells behind an optional-parameter guard refused the spread. `if
  (obj)`, `obj ? … : …`, `!obj` and `obj && …` inspect the value and hand it
  nowhere; returning, assigning, storing or passing it on still refuses.
- **The strict lane matches a call to the function, not to its name.** Two
  behaviours, one build each: `const holder = { run: render }; holder.run()`
  before the key was initialized built clean in production and threw
  `ReferenceError` in the E2E lane (the callee was looked up by the name it was
  spelled with, and the member was called `run`), while an independent method
  that happened to be called `render` (`const holder = { render() { return
  'safe' } }; holder.render()`) refused a valid build with `SIDE_EFFECT`. The
  callee is now resolved through the checker to the function it denotes -
  through object literals, members nested in literals, `holder['run']` and
  const alias chains - so the closure is refused before the key exists and a
  same-named stranger is not.
- **The production audit follows the resolution and the finished graph.** The
  specifier-text audit missed two routes into the codec: a `resolve.alias` entry
  with a RegExp `find` (there is no alias text to search for) and a virtual
  module another plugin resolves with `resolveId` to the package runtime. Both
  built with exit 0 and rendered `pe1.*` in production. The audit now judges the
  modules that really entered the graph (`getModuleIds`), refusing any package
  module that is not `/strippable`, `/selectors` or what those import, and it
  names the importing module and the specifier that resolved there.
- **The forwarding helper is rewritten by binding and by supported form.** A
  local parameter that spelled an imported alias is no longer given the lane's
  arguments, only the one-argument `omitTestIdAttribute(props)` is accepted on a
  DOM element, and clicking through a nested call rewrites both levels without
  producing `…true)void 0, true))`. The stripping copy reads every own
  enumerable value before it drops the reserved key, so a reserved-key getter
  runs in BOTH lanes and the same component renders the same text.
- **The production graph sees dynamic imports.** `await import('…/stamp')` fails
  production with `MACRO_RUNTIME_IMPORT` like a static import, while `import
  type`, all-type-only named imports and `typeof import(...)` are ignored.
  `vite dev` replaces a module's stamp records whole, so a path renamed or moved
  between files is judged on the current text instead of a stale declaration.

- **The strict build no longer changes the application's behaviour.** A stamp
  argument counted as deletable as soon as the callee was recognized, so
  `testIdProps(retryId(label += ' After'))` dropped the mutation and reading
  `card.id` dropped a getter call: production rendered `Before` where the E2E
  lane rendered `Before After`. Every argument is now proven recursively, or the
  build fails with `SIDE_EFFECT` naming the sub-expression to hoist.
- **A hand-written registry no longer ships with a green build.** A strict build
  exited 0 while the artifact kept the test IDs: `const titleId = ids.hero.title`
  over a `{ sid(...), factory(...) }` registry was never removed, because the
  removal pass only accepted bindings that derived from the *generated* registry.
  Such a binding, the registry declaration and the package entry now leave the
  graph (`RETAINED_TEST_ID` guards the artifact if anything still slips through),
  and a value your own code reads fails with `TESTID_IN_BUSINESS_CODE` instead of
  shipping quietly.
- **A hoisted declaration factory is a stamp, not business code.** The documented
  advice "compute it into a `const` before the element" was rejected for
  declarations: `const heroId = hero('w1')` (or `const id = locationName`) read as
  a live use of the `defineTestId` declaration and failed with
  `TESTID_IN_BUSINESS_CODE`, so the hoist threw away the declaration and could not
  be used at all. A read inside a declarator whose own reads are all stamps is now
  treated as part of the stamp chain.
- **The bound stamp proves its argument.** `data-testid={testIdValue(bump())}`
  deleted the attribute without asking the purity prover that the spread form
  already uses, so the call vanished while `<h2 {...testIdProps(bump())}>` was
  rejected 12 lines earlier. It reports the same `SIDE_EFFECT` now.
- **A removed declaration cannot leave a dangling reference across modules.** An
  imported ID used in business code (`<h1>{panel}</h1>`) kept its reference while
  the declaration and the import were removed: production threw
  `ReferenceError: panel is not defined`, the E2E lane rendered. References are
  resolved through aliases, namespace imports and re-export chains before any
  edit is planned; business use reports `TESTID_IN_BUSINESS_CODE` at the usage
  line, and a post-transform net reports `DANGLING_REFERENCE`.
- **The analysed set is the Vite module graph, not the tsconfig file list.** A
  component outside `include`, or a solution-style root config, was skipped while
  Vite bundled it and left `data-testid` in production; a co-located test Vite
  never bundles could stop the build. Modules reached through
  `import.meta.glob` or a template/concatenated `import()` with a static prefix
  are analysed and stripped like any other; `UNANALYZED_MODULE` is reserved for
  what cannot be read at all — a query import (`?raw`, `?url`, `?inline`) or an
  import injected by another build step.
- **A successful strict build cannot leave attributes in the DOM.** A statically
  known key inside a JSX object spread is a raw attribute, and a stamp that omits
  the attribute name is rejected when the project polices a custom `attribute`.
- **Inline source maps no longer carry the removed source.** With
  `build.sourcemap: 'inline'` the map travelled inside the script as base64 and
  still contained the removed declaration and stamp, where no artifact scan could
  see it. `sourcesContent` is nulled and `names` cleared in external and inline
  maps alike.
- **The generated registry can leave the production graph.** A local
  `const key = keys.items.row('BTC', 42)` read only by stamps is removed with
  them; previously the registry module shipped even though the DOM was clean.
- **The CLI rejects a key sample that collides with another factory's selector
  family** (`PREFIX_COLLISION`, both declaration locations), and **`migrate`
  keeps the builder's own semantics**: `sid('market', '', 'label')` yields
  `market-label` (it produced `market--label`), an argument the builder would
  throw on is reported instead of guessed, and a comment above a declaration no
  longer costs it its `aliasPrefixes`.
- **The dev server never serves a stale module.** The plugin answered with the
  plan it built at startup, so a request after an edit returned the old text; the
  content on disk decides now.
- **The spread analysis keeps the object through four more routes.** A tuple
  member replaced after its declaration (`const args = [{}, key]; args[0] =
  props; decorate(...args)`) was read from the initializer, a member under a
  computed name (`{ [slot]: { props } }`) lost the value it stores, a
  destructured member (`const { props: target } = holder`) was not followed, and
  a chain longer than the walk
  (`page.layout.…attrs.props[key] = …`) answered "nothing" instead of
  uncertainty. All four built with exit 0 and rendered a runtime-built
  `data-testid` in production; `generate`, `check` and BOTH lanes report
  `UNSAFE_SPREAD` now. An unknown NAME is kept apart from an unknown VALUE, and
  running out of depth is uncertainty, never a proof of absence.
- **A write into an independent dictionary no longer refuses a spread.** A
  computed read that updates plain data (`dictionaries[locale][token] =
  'After'`, or an object literal `{ [locale]: { greeting } }` handed to a
  helper) made the container "unknowable", so a component spreading `props`
  failed both builds with `UNSAFE_SPREAD` while production rendered nothing
  suspicious. The unnamed member now keeps its value: a computed read returns
  the members the container really stores, and only an unbounded member set
  makes every read unprovable.
- **A strict guard proves the value it names.** Three shapes passed the proof
  and threw in the `PE_TESTIDS=on` lane while production rendered clean: a key
  reassigned through a destructuring pattern (`[key] = …`, `({ key } = …)`,
  `for (key of …)`), a guard calling a local `Number` that shadows the global
  (`const Number = { isFinite: () => true }`), and a closure called through an
  object member (`holder.render()`) before the key is initialized. Each is
  `SIDE_EFFECT` in both lanes now, and the diagnostic names the broken proof;
  the global `Number.isFinite` guard and an unwritten parameter keep working.
- **The coverage gate measures the run that happened.** The package suite spawns
  the CLI hundreds of times, so a run leaves ~1000 V8 dumps; merging them in one
  `c8 report` call silently dropped executed ranges and reported the CLI group
  ~2.4 points low — two runs of the same tree produced the same wrong number and
  failed CI at 94.59% while `migrate`-only runs covered the very lines the merge
  called unreachable. The dumps are now merged in batches
  (`test/ci/check-coverage.mjs`): the same tree reports 97.06% on Node 22 and
  97.2% on Node 24 against the 95% ratchet.
- **The width a spread delivers is the width the tuple has.** The declared type
  was read as the delivered length, so `const prefix: [number?] = [];
  decorate(...prefix, props)` handed `props` to the second parameter while the
  analysis judged the first: the build exited 0 and production rendered
  `data-testid="optional-tuple-width"`. The width is what the literal and its
  writes put there, floored by the type's required slots and bounded by what the
  type allows; an unbounded rest tail makes every position open. `[42]` shifts
  `props` onto the next parameter and is refused again.
- **A stored logical value is a handoff, `void obj` is a read.** `const target =
  input || {}` kept the parameter summary happy because `||`, `&&` and `??`
  counted as a safe read, then wrote through `target`: production rendered
  `data-testid="logical-callee-alias"` from a clean build. The exemption belongs
  to the POSITION, not to the operator - a logical expression in a truthiness
  test is a read, one that is stored or returned is a handoff - so
  `if (input) input.title = …` stays provable. `void _unused;`, the idiomatic
  way to say a parameter is deliberately unused, is a read too (it shipped a
  false `UNSAFE_SPREAD` in the same round).
- **An alias covers assignment, a member and the getter's `this`.** Three routes
  shipped the attribute from a build that exited 0: `let alias; alias = holder`
  (only an initializer was recorded), `const alias = state.holder` (an alias of
  a MEMBER), and `{ attrs: props, get active() { return this.attrs } }` (a getter
  read with no receiver, so `this.attrs` resolved to nothing). Same-identity
  binds are recorded wherever the assignment happens, a member of a known
  container carries that container's identity, and `this` resolves to the object
  the getter is read from; an independent object in the same shape stays
  provable.
- **A destructuring default runs only when the member may be undefined.**
  `const source = { attrs: dictionary }; const { attrs = props } = source`
  joined the default unconditionally, so a write into `dictionary` refused a
  valid build with `UNSAFE_SPREAD` in both lanes. The default joins the member
  only when the member can be missing or explicitly `undefined`; an absent
  member still binds it.
- **The strict lane reads the member at the call.** `holder.render = render`
  followed by `holder.render()` was checked against the literal's arrow, so
  production exited 0 and rendered a stamp whose key was read before
  initialization; the E2E lane threw. A member call (also through another
  container, `state.holder.run()`, or `holder.run.bind(holder)`) resolves at the
  call, and an independent same-named method keeps both lanes green.

### Added

- **The artifact is checked, not assumed** (`verify: 'artifacts'`, default in
  strict): the plugin knows every ID the declarations and builder calls can emit
  and refuses to write a chunk that still contains one, naming the declaration and
  the file. `verify: 'off'` covers a literal that legitimately matches the app's
  own data. `no-restricted-syntax` now also rejects `await await`, the shape an
  `eslint --fix` run produced in the integration suite.
- **The suite owns its contract**: a traceability guard (every runtime export of
  every published entry point, every diagnostic code, CLI command, flag, exit
  code and stripping mode is referenced by a test or recorded as a known gap), a
  conditional-skip guard, and a coverage gate with per-group ratchets.
- **A behaviour oracle for the strict lanes**: every fixture builds twice
  (production and `PE_TESTIDS=on`), both builds are served, and the assertions
  are the application's visible text, page errors, zero attributes in production
  and exact attributes in the E2E lane — not the exit code of a build.
- End-to-end coverage of the dev server and of inline source maps, which decode
  the artifact instead of grepping it.

### Changed

- Literal `sid(...)`/`ns(...)` arguments in `migrate` follow the public builder:
  empty parts are dropped.
- The strict build fails where `1.1.0-rc1` passed. That is the intended
  contract.

### The strict lane's guard contract

A guard only counts when it proves the value the stamp reads: the tested binding
must be immutable (no assignment, `++`/`--`, `delete`, destructuring target or
`for (key of …)` head), `Number` must be the global constructor rather than a
local shadow, and a closure that reads the key must not run before that key is
initialized — including through an object member. A shape outside that contract
fails the build with `SIDE_EFFECT` in both lanes instead of shipping a page that
works in production and throws in the `PE_TESTIDS=on` lane.

### Migration from 1.1.0-rc1

1. Run the strict build. A new failure is one of: `SIDE_EFFECT` (hoist the
   expression into a `const` before the element), `TESTID_IN_BUSINESS_CODE` /
   `DANGLING_REFERENCE` (stop using the ID as UI text), `RAW_ATTRIBUTE` (a raw
   attribute, including a statically known key in a JSX spread), `UNSAFE_STAMP`
   (pass the configured attribute name explicitly), `UNANALYZED_MODULE` (drop the
   `?raw`/`?url` query or make the specifier static), `RETAINED_TEST_ID` (an ID
   still reached a chunk: find the module that kept it, or set `verify: 'off'`
   when the literal is your own data).
2. Re-run `generate-registry check`. A `PREFIX_COLLISION` on a declared
   `keySamples` value means the sample already matches another factory's selector
   family: rename the sample, or declare a directed alias with a reason on both
   sides.
3. Regenerate anything `migrate` produced in the previous candidate: literal
   `sid(...)` arguments now follow the builder, so a value with doubled
   separators was wrong.
4. The public API is unchanged: the DOM-only mode and the `/builder`,
   `/selectors`, `/strippable`, `/registry`, `/vite` entry points keep their
   surface and the structural brand.

## [1.1.0-rc1] - 2026-11-30 — `@playwright-elements/testids` 1.1.0 release candidate

### 🚀 Major Changes

- **`defineTestId` declarations**: declare a test ID next to the component (`defineTestId('weather.retry', { type: 'factory' })`) — a typed runtime value and a statically analyzable declaration in one. Deterministic kebab-case path → value (`weather.locationName` → `weather-location-name`), brand from path or explicit `kind` / `kindMode: 'generic'`.
- **`generate-registry` CLI bin** (works no-config via `npx generate-registry`, on Node ≥ 22 and Bun): scans the TS project, validates (duplicate paths/brands/values, prefix collisions with directed aliases, key samples, `keyCodec` v1 tuples, scope cycles) and deterministically emits a typed `registry.generated.ts` (`ids`, `selectors`, `selectorScopes`, `testIdAttribute`, `keys`). Modes `generate | check | migrate | discover`; exit codes `0/1/2/3`; `--format text|json`; safe atomic writes with lock and ownership header; `check` is read-only. No JSON manifests or generator config.
- **`defineTestIdScope`** in the new browser-safe `/registry` entry (also re-exported as `playwright-elements/testIds/registry`) for scoped selectors.
- **Strict production stripping** via `@playwright-elements/testids/vite` (`testIdsPlugin({ strip: 'strict' })`): AST-level removal of test-ID code and metadata from production bundles (not just the DOM attribute), with build-time errors for raw attributes, business-logic uses and unproven side effects; `PE_TESTIDS` priority matches the runtime emitter; published source maps are sanitized.
- **Compatibility**: all 1.0.x APIs, entry points and the structural brand are unchanged; `playwright-elements/testids` and the full-package subpaths re-export the new helpers; `generate-index` is untouched. Browser entry points still load zero Node/TypeScript/Vite modules (purity guards extended, not weakened).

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
