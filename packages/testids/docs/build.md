# Wire the build

Two decisions, and they are independent:

- **The mode** is chosen by your build config: the plugin is in `plugins` (macro mode) or it is
  not (runtime mode). An environment variable never chooses it.
- **The lane** - does the attribute appear? - is chosen by `PE_TESTIDS`, and the whole matrix is
  in [Environment variables](#environment-variables). A build tool that cannot tell its own dev
  loop from its build - esbuild, webpack, Rsbuild, Nuxt and Angular are such - also takes `lane`,
  which beats `PE_TESTIDS`.

## What is tested

| Tool | Built in CI | Declared |
|---|---|---|
| Vite | 8.4.1 (the pin) and 5.x (the floor, `adapter-vite-floor.spec.ts`, both lanes) | 5 and later; 6.x and 7.x are not run separately |
| esbuild | 0.28.x, the adapter's own devDependency | not a dependency: the plugin is typed structurally and takes whatever esbuild you build with |
| Next.js | 16.4.6, Turbopack and webpack, both lanes, an App Router and a Pages Router page, and `next dev` (`adapter-next.spec.ts`) | not a dependency, and the installed version is not checked: the config and the bundler hooks are typed structurally; other versions are not run |
| webpack | the plugin's hooks and the loader driven with the protocol webpack documents, on the no-framework fixture, both lanes (`adapter-webpack.spec.ts`) | not a dependency: typed structurally against the compiler and loader shapes; Rspack's webpack-compatible loader API works with the same loader |
| Rsbuild | `pluginTestIds` driven through `api.transform` and `api.onBeforeBuild` on the same fixture, both actions (`adapter-rsbuild.spec.ts`) | not a dependency: typed structurally against the plugin API |
| Nuxt | the classic module function driven with a mock Nuxt instance - both hooks, option resolution, the lane on the Vite path (`adapter-nuxt.spec.ts`) | not a dependency: no `@nuxt/kit` import |
| Angular | the esbuild plugin re-export driven as `/angular`, both lanes (`adapter-angular.spec.ts`) | not a dependency: it is the esbuild adapter with Angular's option types |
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
(see [declarations](./declarations.md#put-it-on-an-element)); an entry the project cannot resolve
fails the build with `UNRESOLVED_FORWARD`. `registry` is for a generated module outside the default
`src/testIds/registry.generated.ts`:

```ts
testIdsPlugin({ registry: 'src/generated/test-ids.ts' })
```

The plugin runs with `enforce: 'pre'`, so the stamp is removed **before** JSX lowering: what the
JSX transform sees is an element without the spread, not an element with a value to strip. List it
before any other plugin with `enforce: 'pre'`: it proves a stamp in the module as it is on disk, so
one in a module another plugin changed first is refused as `MACRO_OUT_OF_PROJECT`. A plugin that
changes it in `load` runs first wherever it is listed, and has to leave modules with stamps out.

`vite dev` never refuses a module for a project that is no longer on disk: before a refusal the
plugin looks at the tsconfigs and the sources again, so a fix in another file (the type of a key, a
second declaration of the path, the tsconfig) counts on the next request, without a restart. While a
tsconfig does not parse, saved half-way for one, the modules that did not change keep the verdict
they had, and a stamp in a new or changed one is refused with the tsconfig's own error. An accepted
module is not judged again until a project module changes; a build judges every one.

Vitest runs the plugin as a dev server does. A test file it serves (`*.test.*`, `*.spec.*`, the names
`generate-registry` leaves out of its scan) may write `data-testid` and spread props on any element:
mocks do both, and nothing a served test renders ships. The rules on the macro itself still hold
there, so a stamp in a test file is refused. A mock in a module of another name is judged like any
module, and so is a test file that a build bundles, whatever `PE_TESTIDS` says.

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
variable: the process that runs the dev loop passes it. `registry` and `forward` mean what they mean
for the Vite plugin.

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
- hands esbuild each module it rewrites with every line where it was, so a line esbuild reports
  in it (a path it cannot resolve, for one) is the module's line; a column on a line the adapter
  changed (the first, in a keeping build, which takes the runtime import) is not;
- refuses a module that imports the generated module by a relative `import` (`import type`
  included) whose path, as written or with `.ts` or `.tsx`, is the generated module's, when it
  loads and at that `import` (`MACRO_REGISTRY_IMPORT`): the modules 2.0.1 refused, whether esbuild
  keeps the import or not. Any other route to the generated module builds on this lane, as in
  2.0.1: a re-export, `import()`, `require()`, a `paths` alias, a glob, a `.js` specifier or a
  directory index, for example. The Next.js adapter refuses the module whatever brought it in.

The plugin judges what esbuild hands it, and esbuild hands a module to load to the first plugin
that answers for it: put `testIdsPlugin()` before a plugin that loads the project's modules.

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

## Lane D: Next.js

```ts
// next.config.ts
import type { NextConfig } from 'next'
import { withTestIds } from '@playwright-elements/testids/next'

const config: NextConfig = { reactStrictMode: true }

export default withTestIds(config, { forward: ['next/link#default'] })
```

`withTestIds` returns the async config function Next.js accepts, resolving to the config it is
given, and awaits a function config first. It adds the transform to `turbopack.rules` and to
`webpack`, so `next build`, `next build --webpack` and `next dev` all run it. Keep it the outermost
wrapper, `withTestIds(withBundleAnalyzer(config))`: a wrapper that spreads the config it is given
keeps nothing of a function, so `withBundleAnalyzer(withTestIds(config))` drops the transform
(TypeScript refuses that order in a typed `next.config.ts`).

| Command | The lane |
|---|---|
| `next build` | strips |
| `next dev` | keeps |

`PE_TESTIDS` overrides the command and `lane` overrides `PE_TESTIDS`, as on Lane C. `registry` and
`forward` mean what they mean for the Vite plugin, except that `registry` may omit the extension
(`src/gen/ids` names `src/gen/ids.ts`, or `.tsx`): when the config is evaluated, the option is
keyed by the real path of the module it names, so a symlinked directory or another letter case
names it too. Spell it as the module's path, not as an import of it (`src/gen/ids.js` names
another file); a registry written after the config is evaluated is matched by the path as written.
`root` names the project directory when Next.js runs from another one: `next build app/` does not
change into `app/`.

On this lane the adapter:

- analyses the whole project once per `next build` or `next dev`, when Next.js evaluates the
  config, and fails it with `file:line:col` before a module compiles. Next.js runs loaders in a
  pool of worker processes, so the loader applies the result cached under
  `<distDir>/cache/playwright-elements-testids/` instead of building a TypeScript program in each.
  The other processes of one build reuse that result, and the next build analyses again. A process
  that builds twice in itself reuses it while the project's source files, the compiler options and
  the lockfiles are unchanged, so an edit to a `.d.ts` or to a linked package between those two
  builds is read by the next process that builds;
- in `next dev`, holds the project in the process that evaluated the config. Loaders reach it over
  a localhost connection that answers only the holder of a token, kept in a file only the user can
  read on POSIX (on Windows the file takes its directory's permissions). An edited module is
  analysed alone with the text the loader hands over; the other modules count as they are on disk,
  read again when their file changed and dropped when it is gone, and the project-wide rules (a
  duplicate path) run over all of them. An edit is held to the same rules before it renders
  (measured once, outside Next.js, by judging edits of one module through this analysis alone on
  one project of about 2,000 modules, with and without `forward`: 3.2-3.6 s for the first edit
  and 0.6-1.0 s for each later one; that process held about 3.8 GB). The process that evaluated
  the config does that work, and answers nothing else meanwhile; the first edit after many
  files changed on disk (a branch switch) reads each of them again, up to a whole-project pass.
  Each module handed over is judged on a program of its own (with its text on disk, on the same
  project in several runs: a median of 0.25-0.6 s, up to 1.4 s). A loader waits up to 120 s for its
  answer, the requests ahead of it included, and webpack hands over up to 100 modules at once, so
  after a branch switch the last of them can outlast that wait even on a project of that size; the
  loader then says to restart `next dev`, and the process started again reads the project afresh.
  What is not judged in `next dev` is left to the next build: an edit back to the text the
  project started with is served from the cache, so a clash only that revert creates is not
  reported, and a module whose own file did not change is not judged again (changing a key's type
  in `types.ts` does not re-judge `Row.tsx`). An import that did not resolve in such a module can
  stay unresolved for the modules that read it until its file changes (`types.ts` re-exporting from
  a file created later). A tsconfig edit takes full effect when `next dev` restarts;
- swaps the package's lane flag for the lane's constant in the server and the browser bundle, and
  adds the package to `transpilePackages`: a Pages Router server would otherwise load it from
  `node_modules` and read the flag at run time;
- refuses a build that bundles the generated module (`MACRO_REGISTRY_IMPORT`) when the bundler hands
  it to the loader under its own name or with extensions added to it (see below), and Next.js's
  import trace names the module that brought it in; an inline request that turns the configured
  loaders off (webpack's `!!raw-loader!…`) does not hand it over. Whether an import brings it in
  is the bundler's call, not a rule the adapter guesses: under `verbatimModuleSyntax` Turbopack
  keeps `import { type x }` and webpack drops it;
- judges a module no tsconfig includes as `MACRO_OUT_OF_PROJECT`, except one under `node_modules`,
  which it passes through unjudged as the Vite plugin does: a stamp in a package listed in
  `transpilePackages` is neither stripped nor refused;
- holds the JSX of a `.js`, `.mjs` or `.cjs` module, which Next.js compiles, to a `.jsx` module's
  rules, and refuses a stamp there (`MACRO_SCRIPT_MODULE`): `generate-registry` reads stamps from
  `.tsx` and `.jsx` modules only. The Vite and esbuild adapters read JSX in `.tsx` and `.jsx`
  modules only, as in 2.0.1.

Its loader has to be the first to read a module: it applies the result for the text it analysed,
and refuses a module another loader already rewrote. `withTestIds` puts its Turbopack rule first
under each glob and appends its webpack rules, since webpack runs the pre-loaders it matched from
the last rule to the first. Turbopack runs every rule that matches a module, in the order of the
globs, so the project's rules under the adapter's globs now run before its rules under any other
glob (`*.tsx` before `**/*.tsx`), whatever their order in the config. A rule that names its output
anew (`as: '*.js'` makes `icon.svg` the module `icon.svg.js`) hands that output to the rules of the
new name, the adapter's among them. The adapter knows a rename by its path, one that names no file
and is a file's path with extensions added. A project module it reads, renamed so (`'*.tsx'` with
`as: '*.js'`, or `turbopackAs: '*.js'` or `'*.gen.js'` on an import), is refused in either lane,
since the adapter reads each module of the project once, as it is on disk; leave those modules to
Turbopack's own compiler. The generated registry renamed so is refused as the registry. Any other
output its rules match is judged as a module no tsconfig includes: an svg made a component builds
when its loader emits calls (svgr's default Babel step), and is refused when it emits JSX that
spreads its props on the element or writes the attribute. So is a module renamed another way
(`turbopackAs: 'gen-*.js'` or `'*-gen.js'`), which the adapter does not know as renamed: a stamp
in it is refused, so is a project module's output from the adapter's first pass where it spreads
a stamp (the keep lane) or the forwarding helper's call (either lane) on an element, and the
registry is not refused. An output none of its rules match is not seen,
the registry included: an import with `turbopackLoader` and `turbopackModuleType: 'raw'`, or a rule
under another glob that sets `type` (`'*.svg'` with `type: 'ecmascript'`). An import's own loader
(`turbopackLoader`) runs before the adapter's: `next build` refuses a project module whose text it
changes as text the adapter did not analyse, while `next dev` judges that text as an edit. The
artifact scan and the runtime import audit are Vite's alone, as on Lane C: check the build output
the way that section shows.

## Lane E: webpack

```js
// webpack.config.js
const { TestIdsWebpackPlugin } = require('@playwright-elements/testids/webpack');

module.exports = {
  plugins: [new TestIdsWebpackPlugin({ forward: ['./src/ui/NavLink#NavLink'] })],
};
```

The exact config, including the manual loader wiring (`/webpack/loader` without the plugin), is in
the [package README](../README.md). `TestIdsWebpackPlugin` runs the whole-project analysis at
`beforeRun`/`watchRun` and fails the build with `file:line:col` before a module compiles, and appends
two `module.rules` entries: one routes project sources through the loader with `enforce: 'pre'`, one
swaps the package's lane flag for the lane's constant. The loader also refuses a module that imports
the generated registry (`MACRO_REGISTRY_IMPORT`).

| Command | The lane |
|---|---|
| `mode: 'production'` (or no mode) | strips |
| `mode: 'development'` | keeps |

`PE_TESTIDS` overrides the mode and `lane` overrides `PE_TESTIDS`, as on Lane C. `registry`, `forward`
and `root` mean what they mean for the Next.js adapter. Used standalone, the loader runs the same
analysis on first load, cached per root+registry+lane+forward — without the plugin the project-wide
diagnostics still fail the first module they belong to.

The adapter is typed structurally against the compiler and loader shapes, so the package never
imports `webpack`: Rspack's webpack-compatible plugin and loader API works with the same plugin and
loader.

## Lane F: Rsbuild

```ts
// rsbuild.config.ts
import { defineConfig } from '@rsbuild/core';
import { pluginTestIds } from '@playwright-elements/testids/rsbuild';

export default defineConfig({ plugins: [pluginTestIds()] });
```

`pluginTestIds()` registers two `api.transform` descriptors with `enforce: 'pre'` — one swaps the
lane flag, one rewrites project modules with the shared transform and refuses a registry import — and
runs the whole-project analysis at `api.onBeforeBuild` (the transform triggers it lazily as well, so a
build that skips the hook still fails on the first module).

| Action | The lane |
|---|---|
| `build` | strips |
| `dev` | keeps |

`PE_TESTIDS` overrides the action and `lane` overrides `PE_TESTIDS`. `registry`, `forward` and
`root` mean what they mean for the webpack adapter. Typed structurally against the plugin API: the
package never imports `@rsbuild/core`.

## Lane G: Nuxt

```ts
// nuxt.config.ts
export default defineNuxtConfig({
  modules: ['@playwright-elements/testids/nuxt'],
  testIds: { forward: ['./app/components/NavLink.vue#default'] },
});
```

The module is a plain function in the classic Nuxt format - no `@nuxt/kit` import, so the package
never depends on Nuxt. For Vite builds (the Nuxt 3+ default) the `vite:extendConfig` hook appends
the Vite plugin of Lane A, so everything that lane says applies, including its artifact scan; a
Nuxt-level `lane` is applied through `PE_TESTIDS` for this path, since the Vite plugin reads the
command and the environment, not a `lane` option. For webpack builds the `webpack:config` hook
appends the webpack adapter's loader rules, so Lane E applies, `lane` included. Options are read from
the inline module options first, then the `testIds` key of the Nuxt config.

## Lane H: Angular

```json
// angular.json
{
  "builder": "@angular-builders/custom-esbuild:application",
  "options": { "plugins": ["@playwright-elements/testids/angular"] },
  "configurations": {
    "development": { "plugins": [["@playwright-elements/testids/angular", { "lane": "keep" }]] }
  }
}
```

Angular 17+ builds with esbuild, so this lane is the esbuild plugin of Lane C re-exported with
Angular's option types - no code is duplicated. Angular's esbuild builder hands a plugin no
`command`, so `ng serve` is the same build as `ng build` and the default ("a build strips") would
strip test IDs from a dev-server bundle: pass `lane: 'keep'` in the development configuration, or set
`PE_TESTIDS=on` for the E2E lane. `registry` and `forward` mean what they mean for the esbuild plugin.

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
spread on a plain lowercase tag (`<div>`, not `<motion.div>`), a stamped tag typed as tag names or,
in a module a tsconfig includes, a component named in `forward` is not wrapped in
`omitTestIdAttribute`, when, while `forward` names a component, an opaque spread sits on a
component that a module no tsconfig includes does not declare and name only as a JSX tag or in a type, when a
`forward` entry names a
module or an export the project cannot resolve, or when an emitted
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
