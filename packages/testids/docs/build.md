# Wire the build

Two decisions, and they are independent:

- **The mode** is chosen by your build config: the plugin is in `plugins` (macro mode) or it is
  not (runtime mode). An environment variable never chooses it.
- **The lane** - does the attribute appear? - is chosen by `PE_TESTIDS`, and the whole matrix is
  in [Environment variables](#environment-variables).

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

`testIdsPlugin()` takes no required option. `registry` is the only one, for a generated module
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
  define: { 'process.env.NODE_ENV': '"production"' },
  plugins: [testIdsPlugin()],
})
```

The adapter is a real plugin over the same transform, typed structurally (`{ name, setup }`), so
the package never imports `esbuild` and never depends on it. On this lane the plugin:

- analyses the whole project at `onStart` and fails with `file:line:col` before any module is
  rewritten;
- rewrites each stamp: removed in a stripping build, `stampProps(...)` when `PE_TESTIDS=on`;
- pins `omitTestIdAttribute` to the lane's decision;
- refuses a module that imports the generated module into the browser graph.

It does **not** run the artifact scan: that scan inspects Rollup's emitted chunks and HTML, which
esbuild does not hand over in the same shape. If you need the same verdict, run
`npx generate-registry check` and grep the output for the attribute name:

```bash
npx generate-registry check
grep -r "data-testid\|pe1\." dist/ && echo "RETAINED_TEST_ID in dist" && exit 1
```

## Environment variables

| Value | Effect |
|---|---|
| `PE_TESTIDS=on` | emit, even in a production build (the E2E lane) |
| `PE_TESTIDS=off` | strip, even in a dev build |
| unset | `vite dev` emits; `vite build` strips (macro mode) / `NODE_ENV` decides (runtime mode) |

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
spread on an element with a stamp is not wrapped in `omitTestIdAttribute`, or when an emitted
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
