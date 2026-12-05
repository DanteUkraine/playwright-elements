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
| `@playwright-elements/testids/strippable` | `TEST_IDS_ENABLED`, `createStrippableAttribute`, `createTestIds`, `testIds`, `quote` | browser/node |
| `@playwright-elements/testids/selectors` | `testIdSelector`, `testIdPrefixSelector`, `testIdContainsSelector`, `testIdEndsWithSelector` (CSS strings) | browser/node |
| `@playwright-elements/testids/registry` | `defineTestIdScope`, `isTestIdScope` + scope types | browser/node |
| `@playwright-elements/testids/vite` | `testIdsPlugin` (strict production stripping) | **node only** (Vite config) |
| `generate-registry` (bin) | CLI, see §4 | **node only** |

Full-package equivalents: `playwright-elements` (main), `playwright-elements/testids`,
`playwright-elements/testIds/builder`, `playwright-elements/testIds/selectors`,
`playwright-elements/testIds/registry`. The full package adds Playwright-bound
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

## 3. Emission & runtime flags

- `testIdProps(id, attr?)` → `{ [attr]: id }`, or frozen `{}` when stripped —
  the attribute is absent from the DOM, not empty. `testIdValue(id)` → `id` or
  `undefined` (Angular/Vue binding).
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

- Runs `enforce: 'pre'` (AST transform BEFORE JSX lowering), analyzes the
  whole project once with the TS checker (aliases/namespace/re-exports;
  shadowed locals are not helpers).
- Validated against Vite 8.4.1, `@vitejs/plugin-react` 6.3.1, React 19.3.1 and
  TypeScript 6.0.3 (pinned in `test/toolchain.ts`) on Node 22/24/26. Peers stay
  open (`vite >=5`, `typescript >=5`) — do not narrow them to the tested set.
- Removes: supported `testIdProps` JSX spreads, `testIdValue` bindings,
  `defineTestId`/`defineTestIdScope` declarations, bindings that removed stamps
  alone read (a generated-registry projection, a read from a hand-written
  `sid`/`factory` registry, a pure builder call), and imports left unused — so
  the library, the registry module and the values leave the browser graph
  entirely. Preserves `onClick`, `key`, `ref`, ARIA, other spreads and their
  order, and unrelated module side effects.
- Proof contract for a deleted stamp argument (`SIDE_EFFECT` otherwise): literals,
  reads of bindings **and of data fields**, plain data, and pure builder calls
  whose arguments are proven **for every link of the chain** — not only the
  outermost call. Reading a field is not an effect, so `ids.card.shell(entry.id)`
  and ``ids.crypto.sparkPoint(`${symbol}-${point.openTime}`)`` are legal. The
  proof follows the *value*, because a type describes the shape of a result and
  never how it is produced. A getter is therefore refused in every frame the
  analysis can see: a local literal (`const row: { id: string } = { get id()
  {...} }`), what a local function returns (`getRow(): { id: string }`), an object
  the program rewrites after building it (`Object.defineProperty`,
  `Object.defineProperties`, `Object.assign`, `Object.setPrototypeOf`,
  `Reflect.defineProperty`/`set`/`deleteProperty`, `delete x.y`, `x.y = …` — a
  `const` keeps its binding, not its contents), and what a component receives as a
  prop. Proxies and effectful constructors are refused too: `new Proxy(…)`,
  `Proxy.revocable(…).proxy` and `Proxy['revocable'](…).proxy` run a get trap on
  every read, and a local class whose constructor `return`s anything but `this`
  or calls a mutator on `this` changes what `new` produced — the mutator counts
  spelled directly (`Object.defineProperty(this, 'id', { get })`), through an
  alias of `this` (`const instance = this; Object.defineProperty(instance, …)`),
  or through a function the constructor passes `this` to
  (`constructor() { install(this) }` with `install(o) { Object.defineProperty(o, …) }` —
  local OR imported — or a namespace member (`helpers.install(this)`) —, the
  import resolves to the helper's own module), or through
  a function the constructor actually INVOKES at construction (an IIFE or a
  called local arrow; a merely declared closure runs later and is not descended
  into; a plain non-arrow function has its own receiver, `undefined` in a
  module, so its `this` is not the instance, while an arrow captures it, and
  direct or mutual recursion terminates the walk instead of overflowing it),
  while a plain `readonly` field in the class body still clears the read. Writes reach the stamped object through alias chains AND through
  shorthand members (`const holder = { row }; Object.defineProperty(holder.row,
  'id', …)` writes into row's object; `holder.attrs[key] = v` writes into the
  object `attrs` names, while `box.attrs = …` only replaces box's property).
  A component is whatever its JSX tag resolves to, so `function View(…)` and
  `const View = (…) => …` are the same call sites, and the prop is followed by
  name through an explicit attribute, a forwarded props object
  (`<View {...props} />`, delegating to the intermediate component's own prop) and
  a literal spread (`<View {...{ row }} />`); a cycle guard keeps a recursive
  component finite, and a shorthand name resolves through
  `getShorthandAssignmentValueSymbol`, because the name owns the property symbol
  and not the binding. A conversion is refused the same way: an implicit
  `ToString` of a non-primitive in a template, the concatenation `obj + ''`, an
  `any`/`unknown` substitution (neither proves a primitive), a key expression
  computed inside a literal (`{ [label += ' x']: v }`), and every operator that
  converts an operand — unary `+`, `-`, `~` and the arithmetic, relational,
  equality and bitwise operators (`coercesOperands`), which is why
  `retryId(+value)` with a `valueOf()` is refused. Writes (`=`, `+=`, `++`,
  `delete`), `new`, `await`, tagged templates and calls into user code stay
  refused. The advice is the honest one: hoisting does not make such a read safe —
  the `const` would go with the stamp — so pass a plain value or keep the read in
  code that survives.
  A value the analysis cannot follow (an import, an API result, a callback
  parameter such as `entries.map((entry) => ...)`) stays a data read. Tests:
  `test/vite-purity.spec.ts` (rules), `test/vite-transform.spec.ts` (through the
  adapter), `fixtures/registry-field-reads` (the accepted shapes) and
  `fixtures/stamp-getter-structural`, `fixtures/stamp-key-coercion`,
  `fixtures/stamp-computed-key`, `fixtures/stamp-getter-call`,
  `fixtures/stamp-getter-prop`, `fixtures/stamp-implicit-conversion`,
  `fixtures/stamp-read-proxy-forms` (the refused
  ones, with the E2E lane proving the behaviour the removal would have dropped).
- A hand-written registry needs positive evidence: at least one leaf built by a
  package builder (`sid`/`factory`/`bareFactory`/`unsafeId`/`ns`/`defineTestId`)
  or a `*.testids.ts` module. Shape alone is not evidence — a module-level config
  object of plain data (`WHITELIST_DOMAINS`, `feedUrls`, `defaults`) is
  application data and must not raise `TESTID_IN_BUSINESS_CODE`. Test:
  `fixtures/business-data-not-registry`.
- Removal is driven by deleted stamps, never by "no references": a declaration
  nothing reads stays, a shorthand property (`{ panel }`) counts as a read of its
  binding (the checker resolves the shorthand *name* to the property symbol, so
  the index must ask for the value symbol), and in a Vite **library build** the exported declarations
  of the entry module (`export const version`, `export default defaults`) are the
  public surface and are never removed. The published set is the entry's own
  export table, re-export chains followed — `export const title`, the later
  `const title = ...; export { title }` and `export { title } from './config'`
  are all public, which is what `test/library-exports.spec.ts` proves by importing
  the emitted module in both lanes. A stamp-only const whose initializer
  writes is refused with `SIDE_EFFECT`, and the message says how to split the
  write from the read (`label += ' After'; const key = label`,
  `fixtures/hoisted-write-side-effect`, `fixtures/hoisted-assignment-split`); a
  write in an inner call of a builder chain is proven like any other argument
  (`fixtures/stamp-chain-side-effect`). The post-transform net reads positions,
  not names: `export { title } from './config'` binds from that module, so
  removing the local `import { title } from './config'` is not a
  `DANGLING_REFERENCE`, while a local `export { title }` over a removed binding
  still is. Tests: `fixtures/library-mode-exports` (all four export shapes), and
  the library entry case in `fixtures/registry-field-reads`.
- One statement is decided once. Declarators of one `const` can leave through
  different passes (a `defineTestId` declaration and a stamp-only key): if every
  declarator leaves, the statement goes with them, and a surviving list keeps
  valid separators and its comments (`fixtures/stamp-two-declarators`,
  `fixtures/stamp-mixed-declarators`).
- A local module is dropped with its last import only when evaluating it cannot
  do anything but declare. The test is a whitelist: declarations, type-only
  statements, and imports/re-exports whose own target is inert. Any control flow
  (a top-level `if`, `for`, `try`), an expression statement, a static block or an
  initializer that calls/constructs/awaits/assigns is an effect, and so is a
  re-export of a module that has one — a barrel (`export { stamp } from './tick'`)
  is not inert merely because it only re-exports. Every import-time mechanism
  counts, not only an expression statement: a namespace (an IIFE whose exported
  consts are assigned when the module evaluates), a computed member name in a
  class (computed at definition even for an instance member), a decorator, an
  enum member initialiser (`enum E { A = f() }`), a class `static {}` block, an
  update expression or `delete` inside one (`static { state.value++ }` writes when
  the class is defined), a default or a computed key inside a binding pattern
  (`const { title = (document.title = 'x') } = config` runs with the declaration),
  a heritage expression and an `import x = require('y')`. Otherwise the import
  survives as `import './x';` so the module effect still runs. Tests:
  `fixtures/reexport-side-effect`, `fixtures/reexport-transitive-effect`,
  `fixtures/reexport-top-level-if`, `fixtures/reexport-namespace-effect`,
  `fixtures/reexport-class-member-effect`, and the transform cases in
  `test/vite-transform.spec.ts`.
- FAILS the strict build (with `file:line:col`) on: raw `data-testid`/custom
  attribute (`RAW_ATTRIBUTE`, including a statically known key inside a JSX
  object spread: an inline literal, a computed but statically known key, a nested
  spread, a const-bound local object, an object a local helper returns, a value
  chosen by a conditional or a `&&`/`||`/`??` chain), a spread **object literal**
  whose key is computed at runtime (it could be the policed attribute and no
  static rule can exclude it; only a `const` fixes a key, so a reassigned `let` is
  a computed key, and a numeric literal is the static name `"0"`), a write into an
  object a spread reads after its declaration — through a local function's
  parameter at its real position (`decorate({ x, y }, attrs)`, `decorate({}, attrs)`,
  a named function expression called through its variable), through a shorthand
  holder member (`holder.attrs[key] = v`), through a REST parameter at its real
  argument position (`function decorate(...items) { items[1][key] = v }` called as
  `decorate(attrs, other)` writes into the SECOND argument only — the static
  element index selects the argument; a runtime index keeps every argument from
  the rest position on suspect; a rest write forwarded through a nested call
  (`inner(first, second)`) maps to the actual argument index; a static tuple
  spread at the call site (`decorate(...args)` with `args = [other, attrs] as
  const`) maps the element index onto the tuple's element; namespace members
  (`helpers.decorate(...)`), re-export chains and import cycles resolve the same
  as named imports (cycle summaries settle to a fixpoint)), or through a SETTER for
  the written key whose body can add the attribute — every spelling of the write
  runs the setter (`attrs.title = v`, `attrs['title'] = v` and
  `Reflect.set(attrs, 'title', v)` are the same operation), the setter may be
  declared on the object or installed by a keyed mutator with either descriptor
  spelling (`set: function (v) { … }` or the shorthand method `set(v) { … }`), and
  its body may add the attribute directly or through a helper it calls with
  `this` (`writeMarker(this)`, local OR imported), so `attrs.title = 'updated'`
  is safe only when no
  `title` setter can write `data-testid`) — refused with `RAW_ATTRIBUTE` naming the
  write (`fixtures/spread-write-forms`, `fixtures/spread-setter-rest-forms`; the
  safe shapes in `fixtures/spread-safe-writes`), a local
  `let`/`var` spread object (its initialiser is not what the element renders), a
  member of any kind whose name is computed — `{ get [key]() {} }` ships the
  attribute exactly like a written key — the attribute written in the HTML entry
  (`RETAINED_ATTRIBUTE` at `index.html:line:col`; Vite emits HTML after
  `generateBundle`, so `transformIndexHtml` is the hook, and the scan reads HTML
  as HTML — names are case-insensitive and count only in the name position, so
  `title="data-testid is reserved"` is a value, a comment or a text node that
  mentions the attribute is not one, and the content of the raw-text elements
  (`textarea`, `title`, `style`, `script`, `xmp`, `iframe`, `noembed`,
  `noframes`, `plaintext` - the last has no end tag) is never markup, while
  `<noscript>` IS scanned (with scripting disabled its content is DOM); HTML and
  SVG files in `public/` - through symlinks too - are copied to the output
  verbatim after `generateBundle`, so they are scanned as sources and fail with
  `RETAINED_ATTRIBUTE` at `public/…:line:col` (skipped when
  `build.copyPublicDir: false`), and the FINAL HTML asset is scanned in memory
  in `generateBundle` with `order: 'post'` — after vite:build-html applied every
  `transformIndexHtml` hook, so an `order: 'post'` injection cannot add the
  attribute, and `build.write: false` is covered too because nothing needs to
  reach the disk. A plugin whose own `generateBundle` runs AFTER ours
  (`enforce: 'post'` + `order: 'post'`) and rewrites `bundle['index.html'].source`
  is still refused where all hooks share one mutable bundle object (rollup, Vite
  5.4.21): `closeBundle` — the last hook, running also with `build.write: false` —
  re-scans that shared object and fails on the change; with several rollup
  outputs EVERY output's bundle is re-scanned, not only the last one.
  `writeBundle` then scans
  every emitted file ON DISK (HTML with coordinates, every other text artifact
  for the attribute name and for retained IDs), which is the final word on both
  engines. The API boundary: on rolldown-vite (Vite 8) each `generateBundle` hook
  gets its own bundle copy and no hook after the last one holds the final bundle,
  so with `build.write: false` such a mutation reaches the RETURNED `output` but
  is invisible to earlier plugins — a programmatic consumer verifies the returned
  output itself. The same `closeBundle` pass re-sanitizes every captured
  bundle's source maps (`chunk.map.sourcesContent`, the serialized `.map` asset,
  inline `sourceMappingURL` payloads): on rollup (Vite 5.4.21) a late
  post-`generateBundle` hook cannot put removed source text back into the
  returned output either (also with `build.write: false`, in every one of
  several outputs); on rolldown-vite (Vite 8) the returned output stays outside
  the API, while the files written to disk are cleaned in `writeBundle` on both
  engines. The check parses tags instead of searching text: an attribute
  is a NAME inside a tag, outside quoted values — valueless
  (`<div data-testid id=\"root\">`), valued, and any case all count, while a
  longer name (`data-testid-other`), a plain text mention, a comment, and a
  mention inside another attribute's value (`title=\"a>b\"`,
  `title=\"data-testid = xyz\"`) do not:

  ```ts
  const hasTestIdAttr = (html: string): boolean => {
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
      const inner = html.slice(i + 1, end).replace(/^[a-zA-Z][^\s/>]*/, '');
      for (const attr of inner.matchAll(/([^\s=/>]+)(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]*))?/g)) {
        if (attr[1].toLowerCase() === 'data-testid') return true;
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

  Each HTML input's module scripts resolve relative to that page
  (`admin/index.html` with `src="./main.tsx"` loads `admin/main.tsx`;
  root-relative `/…` against the Vite root). The entry scan reads the file as
  HTML: a `<script>` inside an HTML comment never loads, the content of the
  raw-text elements (`textarea`, `title`, `style`, `xmp`, `iframe`, `noembed`,
  `noframes`, `plaintext`) is text — a `<script src=...>` inside a `<textarea>`
  is a sample, not an entry — and the tag's
  attributes are parsed as name/value pairs, so text inside a quoted value
  (`data-note='src="/src/unused.tsx"'`) is a value, not a `src`, and `data-src`
  is not a `src` — its file never enters the graph. A query or hash on the `src`
  (`/extra/main.tsx?v=1`) is not part of the file path. Attribute values are
  decoded as the browser decodes them (`/extra/side&#46;ts` loads
  `/extra/side.ts`), and every `src` and inline-module import resolves the way
  Vite resolves it: `resolve.alias` applies, a plain query is cache busting,
  while Vite's special queries (`?raw`, `?inline`, `?url`, `?worker`) keep the
  file OUT of the analysed graph on purpose (it ships verbatim and fails as
  `UNANALYZED_MODULE`). An INLINE module
  script (`<script type="module">import "/extra/side.ts"</script>`) is bundled
  as a module of the page, so its static imports join the graph too: the module
  Vite bundles there (even outside `tsconfig.include`) is analyzed, so it never
  shows up as `UNANALYZED_MODULE`; but an inline module that writes a literal
  HTML tag carrying the attribute (`innerHTML += '<p data-testid="…">'`) is
  refused with `RETAINED_ATTRIBUTE` at `index.html:line:col` (every string
  literal of an emitted chunk is read as HTML for the same reason), while a
  plain text mention of the name is not an attribute use. The
  attribute name reaching a chunk through a
  spread the analysis could not read (`RETAINED_ATTRIBUTE`), stamp with
  mismatched attribute or with the attribute name
  omitted while `attribute` is configured (`UNSAFE_STAMP`), test ID used in
  business logic (`TESTID_IN_BUSINESS_CODE`), unproven side-effecting argument
  (`SIDE_EFFECT`), a name that survives its own removal (`DANGLING_REFERENCE`, a
  post-transform net), and a test ID that still reaches an emitted chunk
  (`RETAINED_TEST_ID`, a bundle-level scan; `verify: 'off'` opts out).
  Attribute names and object keys are compared the way the DOM compares them, so
  `DATA-TESTID` in JSX or `'DATA-TESTID'` in a spread key is the same attribute.
  Property forwarding (`{...props}`) stays legal: it is a value from elsewhere,
  not a literal key, and the attribute scan covers the literal name. The value
  scan is collision-aware — a token the analysed sources also use as ordinary
  data (`className="app-root"` beside a test ID `app.root`) is not evidence of
  residue, while the attribute name is refused unconditionally. Tests:
  `fixtures/jsx-spread-*`, `fixtures/html-attribute-entry`,
  `fixtures/class-name-collision`, `fixtures/retained-id-collision`.
- The dangling net reads positions, not names: a member name that happens to
  match a removed declaration declares a shape rather than reading the binding,
  so an interface property, class field, method, accessor, enum member, object
  key, JSX attribute name and label are not findings, while a shorthand
  `{ panel }`, a destructuring write, a `typeof`, a call, a JSX attribute *value*
  and a type reference are (`fixtures/dangling-member-name`).
### Integration requirement: the attribute is not application state

A strict production build serves no test attributes, so application code must
never read one. An animation keyed by `element.dataset.testid`, a persisted
`data-testid`, or a stored selector behaves differently in the E2E lane
(`PE_TESTIDS=on` keeps the attribute) and in production (it is gone) — the same
code with two behaviours, and the production one is the bug. Key by an
identifier the application owns (`data-card-id`, a store key, a row id) and let
the attribute stay a test hook. Fixtures:
`fixtures/dom-attribute-not-a-business-key`, and
`fixtures/flip-drag-card-keys` with `test/flip-drag.spec.ts` — a board whose drag
reorder compares `data-card-id` of the dragged card with the drop target,
asserted by a real drag in Chromium in both lanes (identical keys, zero
attributes in production, expected stamps in the E2E lane, `a b c` → `b a c`).

A product that compares the stamped attribute (Info Board's board FLIP read
`getAttribute('data-testid')` and compared it with `drag.id`) must be refactored
before it upgrades the factory: pass a stable `data-card-id` from the card shell,
read it in the grid and compare that. The library PR cannot fix it — the
attribute is genuinely gone from production — so the product MR owes the change
and the `flip-drag-card-keys` fixture is the shape to copy.

- The analysed set is the Vite module graph, not the tsconfig file list: the walk
  starts at the real entries (rollup input, library entry, `index.html` scripts)
  and additionally expands `import.meta.glob(...)` (string or array, `*`/`**`,
  negation) and template or concatenated `import()` with a static directory
  prefix — exactly the constructs Vite itself turns into modules. A file reached
  through a glob is analysed and stripped like any statically imported one.
- `UNANALYZED_MODULE` remains the hard stop for what genuinely cannot be read:
  the bundle contains an application module (`root` only — a linked dependency is
  never rewritten) that the analysis never saw. In practice that is a query
  import (`?raw`, `?url`, `?inline`) — the file's source ships verbatim, so
  nothing can be stripped from it — or an import injected by another build step.
  A specifier computed at runtime never gets here: Vite cannot bundle it either,
  so nothing of it is emitted. There is no `allow` list in 1.1.0: import the
  module normally, or drop the query.
- A binding that only removed stamps read is removed with them: a local `const`
  computed from the generated registry (`const key = keys.items.row('BTC', 42)`)
  and a read from a hand-written registry (`const titleId = ids.hero.title`,
  where `ids` is a module-level object/array literal whose leaves are plain data
  or `sid`/`factory`/`bareFactory`/`unsafeId`/`ns` calls). The registry module
  then leaves the graph. A runtime read of such a value is
  `TESTID_IN_BUSINESS_CODE` at the usage line; plain app data that happens to
  feed a stamp (`const label = 'Before'`) is not a test ID and is left alone.
- The emitted bundle is scanned for the values the declarations and builder calls
  can emit (quoted-literal match, so minifier tables and base64 inline maps never
  hit). A surviving copy fails the build with `RETAINED_TEST_ID` naming the
  declaration and the chunk — the contract is about the artifact, not about the
  analyser's confidence. `verify: 'off'` exists for a literal collision the app
  cannot rename and must be justified in review.
- Deletable stamp argument — the whole expression is removed with the stamp, so
  only an expression whose evaluation has no observable effect is accepted:
  literals, template literals with deletable substitutions, reads of bindings,
  plain data (object/array literals of literals, or a `const` bound to one), and
  calls to pure builders (`defineTestId`, `defineTestIdScope`, `sid`, `factory`,
  `bareFactory`, `unsafeId`, `ns`, generated-registry projections) whose own
  arguments are deletable. Anything else — a call to user code, a property read
  that may run a getter, `await`, `new`, an assignment, `++`, `delete`, a
  conditional — fails with `SIDE_EFFECT` naming the offending sub-expression and
  asking to compute it into a `const` before the element.
- Declarations and imports are matched through aliases, namespace imports and
  re-export chains; a read in another module blocks the removal and reports
  `TESTID_IN_BUSINESS_CODE` at the usage line. A read that sits inside a
  declarator whose own reads are all stamps is not a business read: the hoist the
  docs recommend (`const heroId = hero('w1')`, `const id = locationName`) removes
  the declaration together with the const.
- When the last imported name of a module goes, the import keeps its evaluation
  (`import './x';`, `export {} from './x';`) unless the module is this package, a
  generated registry, or a package declaring `"sideEffects": false`.
- Flag priority matches the emitter: `PE_TESTIDS=on` keeps attributes in a
  production build (E2E lane), `PE_TESTIDS=off` strips even in dev, otherwise
  stripping applies to `vite build` only.
- Artifact contract: production HTML/JS/CSS/lazy chunks contain no test DOM
  attributes, values, prefixes, registry keys, scope metadata, or generated
  module content; published source maps never return removed text
  (`sourcesContent` nulled, `names` cleared and the name indices rewritten in
  `mappings`, so the map stays decodable) — in a separate `.map` file and in
  an inline `sourceMappingURL` alike, which has to be decoded, cleaned and
  re-encoded because an artifact scan cannot see inside base64. Prove it with unique control IDs
  in a bundle scan — a green typecheck or a grep for one string is not proof.
- DOM-only mode (default, no plugin) remains for other bundlers/frameworks.
  webpack/Babel adapter is a future addition — do not claim it works.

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
| `RAW_ATTRIBUTE` / `UNSAFE_STAMP` / `SIDE_EFFECT` / `TESTID_IN_BUSINESS_CODE` / `DANGLING_REFERENCE` | strict build violations | use `testIdProps(defineTestId(...))`, keep IDs out of business logic, extract side-effecting calls |
| `RETAINED_TEST_ID` | a test ID the analysis planned to remove still appears (quoted) in an emitted chunk | find the module that kept it, or set `verify: 'off'` if the literal is your own data |
| `UNANALYZED_MODULE` | the bundle carries an application module the analysis could not read (a query import such as `?raw`/`?url`, or an import injected by another build step) | import the module normally, or drop the query |
| `DECLARATION_PATH` / `DECLARATION_GRAMMAR` / `DECLARATION_TYPE` / `UNKNOWN_OPTION` / `DUPLICATE_OPTION` | declaration grammar violation | use literal options only |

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
