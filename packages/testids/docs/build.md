# Wire the build

Two decisions, and they are independent:

- **The mode** is chosen by your build config: the plugin is in `plugins` (macro mode) or it is
  not (runtime mode). An environment variable never chooses it.
- **The lane** - does the attribute appear? - is chosen by `PE_TESTIDS`, and the whole matrix is
  in [Environment variables](#environment-variables). A build tool that cannot tell its own dev
  loop from its build - esbuild is one - also takes `lane`, which beats `PE_TESTIDS`.

## What is tested

| Tool | Built in CI | Declared |
|---|---|---|
| Vite | 8.4.1 (the pin) and 5.x (the floor, `adapter-vite-floor.spec.ts`, both lanes) | 5 and later; 6.x and 7.x are not run separately |
| esbuild | 0.28.x, the adapter's own devDependency | not a dependency: the plugin is typed structurally and takes whatever esbuild you build with |
| TypeScript | 6.0.3, plus a spec that rejects 7 | peer range `>=5.0.0 <7.0.0` |

The lanes are proved in a browser, not inferred: macro mode by building a three-component fixture
and reading the DOM (`adapter-macro.spec.ts`), runtime mode by building a template-shaped app with
no plugin at all and reading the DOM in all three cells - production strips, a `development` define
keeps, `PE_TESTIDS=on` keeps (`runtime-mode.spec.ts`).

The floor is built, not assumed: a range nobody runs is a range nobody knows, and this adapter
carried two Vite 5 workarounds in its test toolchain while the pin had moved to 8.4.1. A version
outside the table is not refused by the plugin - it simply has no CI behind it.

## Lane A: Vite

```ts
// vite.config.ts
import { testIdsPlugin } from '@playwright-elements/testids/vite'

export default defineConfig({ plugins: [testIdsPlugin(), react()] })
```

`testIdProps` is not imported anywhere: the build rewrites the call, and the `types` line below
is what puts the name in the type system of the modules that use it.

```json
// tsconfig.json
{ "compilerOptions": { "types": ["@playwright-elements/testids/macro"] } }
```

`testIdsPlugin()` takes no required option. `forward` names the components that pass a stamp on
(see [declarations](./declarations.md#put-it-on-an-element)); `registry` is for a generated module
outside the default `src/testIds/registry.generated.ts`:

```ts
testIdsPlugin({ registry: 'src/generated/test-ids.ts' })
```

The plugin runs with `enforce: 'pre'`, so the stamp is removed **before** JSX lowering: what the
JSX transform sees is an element without the spread, not an element with a value to strip.

## Lane C: esbuild

```ts
// build.mjs
import { build } from 'esbuild'
import { testIdsPlugin } from '@playwright-elements/testids/esbuild'

await build({
  entryPoints: ['src/main.ts'],
  bundle: true,
  outdir: 'dist',
  plugins: [testIdsPlugin()],
})
```

esbuild hands a plugin no `command`: `esbuild --serve` and `esbuild` are the same build, and the
lane is fixed when the build starts. `lane` is how a dev bundle keeps its IDs:

```ts
testIdsPlugin({ lane: 'keep' })
```

| `lane` | The build |
|---|---|
| `'strip'` (default) | removes the stamps |
| `'keep'` | keeps them, as `vite dev` does |

`lane` wins over `PE_TESTIDS` in both directions. It is a build decision, not a second environment
variable: the process that runs the dev loop passes it.

`define: { 'process.env.NODE_ENV': ... }` used to be part of this snippet and no longer decides
anything here: the lane is a constant of the module the build compiles, so `NODE_ENV` changes what
your own code sees, not what the adapter emits. Set it as `define` if your code reads it - the
adapter does not.

The adapter is a real plugin over the same transform, typed structurally (`{ name, setup }`), so
the package never imports `esbuild` and never depends on it. On this lane the plugin:

- analyses the whole project at `onStart` and fails with `file:line:col` before any module is
  rewritten;
- rewrites each stamp: removed in a stripping build, `stampProps(...)` in a keeping build;
- pins `omitTestIdAttribute` to the lane's decision;
- refuses a build that bundles the generated module. A module that names it - an import, a
  re-export, `import()` or `require()` of a string, resolved as the module's tsconfig resolves it
  (a `paths` alias, a `.js` specifier) - is refused at that line; however else the build reaches
  it (a computed `import()`, a glob), the generated module itself is refused when it is loaded.
  `import type` and `export type … from` are erased and reach nothing.

Two checks stop at this boundary. The first is the artifact scan, which inspects Rollup's emitted
chunks and HTML - esbuild does not hand them over in the same shape. If you need the same verdict,
run `npx generate-registry check` and grep the output for the attribute name:

```bash
npx generate-registry check
grep -r "data-testid\|pe1\." dist/ && echo "RETAINED_TEST_ID in dist" && exit 1
```

Nor does it audit the runtime import graph. Vite fails `MACRO_RUNTIME_IMPORT` when a stripping
build pulls `@playwright-elements/testids/stamp` into a chunk; on this lane that import is not
looked at, so a stripping build that imports it still gets the runtime - and with it the attribute
builder. The registry import guard is the one that runs here. If your stripping build must be
provably empty of the runtime, use the Vite adapter or check the bundle yourself:

```bash
grep -r "@playwright-elements/testids/stamp" dist/ && echo "RUNTIME_IMPORT in dist" && exit 1
```

## Environment variables

| Value | Effect |
|---|---|
| `PE_TESTIDS=on` | emit, even in a production build (the E2E lane) |
| `PE_TESTIDS=off` | strip, even in a dev build |
| unset | `vite dev` emits; `vite build` strips - in macro mode because the plugin picks the lane, in runtime mode because the bundler folds `NODE_ENV="production"` |
| unset, in a browser bundle with no `define` at all | strips: an artifact that cannot say whether it is production carries no attribute |

Measured on a one-component fixture, macro mode, `vite build`:

| `PE_TESTIDS` | `--mode` | `pe1.` in the bundle |
|---|---|---|
| unset | `production` | 0 |
| unset | `development` | 0 |
| `on` | `production` | 1 |
| `off` | `development` | 0 |

A **build** strips whatever `--mode` says; `vite dev` always emits, because the stamp is rewritten
to `stampProps(...)` before it reaches the browser and no variable is involved.

## What each lane puts in the bundle

| Mode | Lane | `data-testid` | Bundle |
|---|---|---|---|
| Macro | `vite dev` | present | value + codec |
| Macro | `PE_TESTIDS=on vite build` | present | value + codec |
| Macro | `vite build` | absent | nothing - 222 bytes measured, zero `pe1.` |
| Runtime | `vite build` with a defined `NODE_ENV` | absent | value builder + `pe1.` codec - 6 850 bytes measured |

## What fails a build

Macro mode fails the build - it does not warn - when a declaration is malformed, when one path has
two declaration sites, when a raw or hand-written attribute can reach a DOM element, when an opaque
spread on a DOM element is not wrapped in `omitTestIdAttribute`, or when an emitted
chunk, the HTML entry, `public/` markup or a source map still carries the attribute name or a
test-ID value.

`tsc --noEmit` proves none of this: it checks signatures only. Build for real.

## Check it worked

```bash
npx vite build
grep -r "data-testid\|pe1\." dist/ ; echo "exit=$?"    # expect: no match, exit 1
PE_TESTIDS=on npx vite build
grep -rc "pe1\." dist/assets/*.js                       # expect: at least one match
```
