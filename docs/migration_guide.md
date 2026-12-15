---
layout: default
title: Migration Guide
---
[Go to Main Page >>](./../README.md)

# Migration Guide

> **Guide for migrating to playwright-elements version 1.19.0+**

## Version 1.19.0: Assertions work automatically; new `testIds` module

### Overview

Version 1.19.0 introduces two notable changes:

1. A new **type-safe `testIds` module** for test ID generation (see [TestIds Module](#testids-module-1190)).
2. **Assertions now work automatically** when you import from `'playwright-elements'` — `expect()` and `softExpect()` directly use `@playwright/test`'s `expect`, so custom matchers added via `expect.extend()` work out of the box. No provider configuration is required for `@playwright/test`.

---

## What Changed

| **Before 1.19.0** | **After 1.19.0** |
|-------------------|------------------|
| `expect()` worked out of the box | `expect()` / `softExpect()` still work out of the box — they now use `@playwright/test`'s `expect` directly |
| Custom matchers needed extra wiring | Custom matchers added via `expect.extend()` work automatically with full TypeScript autocomplete |
| `TestId` used a `unique symbol` brand | `TestId` uses a **structural string brand** (`__testIdBrand: "pe/testids"`) — types are interoperable across installed copies |

---

## Assertions in 1.19.0

### For `@playwright/test` users — no action needed

Assertions work automatically. `expect()` and `softExpect()` directly use `@playwright/test`'s `expect`:

```typescript
import { test } from 'playwright-elements';

test('my test', async ({}) => {
  await $('.element').expect().toBeVisible();
  await $('.element').softExpect().toBeVisible();
});
```

This works because importing from `'playwright-elements'` (or `'playwright-elements/test'`) pulls in `playwright.test.fixtures`, which configures assertions for you.

### Custom matchers — automatic

Custom matchers added via `expect.extend()` work seamlessly with WebElement instances and provide full TypeScript autocomplete — no configuration required:

```typescript
import { expect } from '@playwright/test';
import { test, $ } from 'playwright-elements';

expect.extend({
  async toHaveCustomValue(locator, expected) {
    const value = await locator.getAttribute('data-custom');
    return { pass: value === expected };
  }
});

test('custom matcher', async ({ goto }) => {
  await goto('/');
  await $('[data-testid="my-element"]').expect().toHaveCustomValue('test');
});
```

### For custom test frameworks — optional

If you are **not** using `@playwright/test`, you can inject your own assertion library. This is optional and only needed for non-Playwright frameworks:

```typescript
import { WebElement } from 'playwright-elements';
import { myExpect, mySoftExpect } from 'my-test-framework';

// Configure once in your test setup
WebElement.setExpectProvider({
  expect: myExpect,
  softExpect: mySoftExpect
});

// Now all WebElement instances use your custom expect
await $('.element').expect().toBeVisible();
```

`setExpectProvider()` accepts an `ExpectProvider` (`{ expect, softExpect }`). `useExpect(provider)` is a deprecated alias kept for backward compatibility.

---

## Test IDs (2.0)

`@playwright-elements/testids@2.0.0` keeps one way to declare an ID and deletes the rest. The
1.x builder, the declarative API and three subpaths are gone — not deprecated.

### What changed

| 1.x | 2.0 |
|---|---|
| `import { testIdProps } from '@playwright-elements/testids'` | delete the import — `testIdProps` is the macro (`"types": ["@playwright-elements/testids/macro"]`) |
| `sid`, `factory`, `bareFactory`, `ns`, `unsafeId`, `defineTestId`, `defineTestIdScope` | `stampId('path')` in code, `{...testIdProps('path')}` in JSX |
| `testIdValue(id)` | `testIds.value(id)` |
| `createStrippableAttribute`, `createTestIds`, `quote` | `testIds` |
| `testId*Selector` helpers | `stampSelector`, `stampExactSelector`, `stampFamilySelector` |
| `testIdsPlugin({ macro: true, strip: 'strict' })` | `testIdsPlugin()` |
| `/builder`, `/registry`, `/selectors` subpaths | removed — the generated module imports `/stamp` only |
| `migrate`, `discover`, `--macro`, `--no-selectors` | `generate-registry generate \| check` |

`omitTestIdAttribute(props)`, the `data-testid` attribute, the `pe1.` value format and the
`PE_TESTIDS` precedence are unchanged.

Two attribute knobs went away, because neither could be honoured end to end:

- `generate-registry --attribute` — the adapters and `stampProps` always write `data-testid`, so
  a registry that named another attribute described a DOM the stamps never produce. The flag now
  exits 2 with `[ARGUMENTS] Unknown option '--attribute'`, and the generated `testIdAttribute` is a
  constant.
- `testIdsPlugin({ attribute })` — gone with the rest of the 1.x options.

`setTestIdAttribute` (root entry) stays, with one honest scope: it syncs `$byTestId` with
Playwright's own `use.testIdAttribute`, for applications whose existing markup uses a different
attribute. The **stamps** still emit `data-testid`; a project that configures another attribute for
its own selectors is not stamping its elements.

### Step 1 — replace the declarations

The 1.x registry file disappears: write the ID where the element is. Of the 1.x API, the two
functions that 2.0 does not export either way - `defineTestId` and `defineTestIdScope` - are refused
with `LEGACY_DECLARATION` and their coordinates, so the analyzer finds them for you. `sid`,
`factory` and the other 1.0.1 factories are not diagnosed: 2.0 has no export by those names, so the
import itself is the error and `tsc` reports it before any build runs.

```tsx
// before
import { testIdProps } from 'playwright-elements';
import { ids } from './testIds';
<button {...testIdProps(ids.login.submit)}>Login</button>

// after — no import, the path is the ID
<button {...testIdProps('login.submit')}>Login</button>
```

A repeated element takes a `string`-typed local key, computed into a `const` first: the analyzer
refuses a call or a template literal in the spread (`MACRO_KEY_FORM`), because the registry is
generated statically.

```tsx
const productKey = String(product.id)
<li {...testIdProps('catalog.product', productKey)}>{product.name}</li>
```

Two things change in the DOM, and both break selectors written against 1.0.1:

- **The value.** A stamp used to write its path (`data-testid="submit-button"`). It now writes an
  encoded value (`data-testid="pe1.login.submit"`), and a keyed instance appends `@<length>:<key>`
  (`pe1.watchlist.row@4:AAPL`). Select through the generated `selectors`, not by literal string.
- **The attribute.** It is always `data-testid`. `createStrippableAttribute` built attributes with
  any name (`data-section-kind` and friends); 2.0 has no equivalent, and a project that needs one
  keeps testids 1.0.1.

### Step 2 — enable the macro

```ts
// vite.config.ts
import { testIdsPlugin } from '@playwright-elements/testids/vite';
export default defineConfig({ plugins: [testIdsPlugin(), react()] });
```

```json
// tsconfig.json
{ "compilerOptions": { "types": ["@playwright-elements/testids/macro"] } }
```

An esbuild project uses `@playwright-elements/testids/esbuild` and the same analysis; a
template project (Vue, Angular) skips the plugin and follows the runtime lane
(`testIds.value(stampId('path', key))`).

### Step 3 — generate the module

```bash
npx generate-registry generate   # writes src/testIds/registry.generated.ts
npx generate-registry check      # CI gate: exit 1 when stale, 2 on a declaration error
```

The generated `ids` and `selectors` replace the hand-written registry, and they are typed, so a
typo is a compile error instead of a failing selector.

### Step 4 — delete the 1.x helpers

A component that forwards unknown props keeps one helper:

```tsx
import { omitTestIdAttribute } from '@playwright-elements/testids/strippable';
<section {...omitTestIdAttribute(rest)} {...testIdProps('panel.root')}>
```

`$byTestId` stays on the root package, exact-only. Prefix/contains/ends-with selection is the
generated module's `family()` entry.

---

## Frequently Asked Questions

### Q: Why was this change made?

A: To add a type-safe `testIds` module and to make `expect()` / `softExpect()` use `@playwright/test`'s `expect` directly, so custom matchers added via `expect.extend()` work automatically with full TypeScript autocomplete.

### Q: Do I need to change my existing Playwright tests?

A: **No**, assertions are automatic for Playwright Test. Your existing tests will continue to work without any changes.

### Q: Can I still use custom matchers?

A: **Yes!** Custom matchers added via `expect.extend()` work automatically with WebElement instances — no configuration required. See [Custom matchers — automatic](#custom-matchers--automatic) above.

### Q: Can I use a custom assertion library?

A: Yes, but only if you are not using `@playwright/test`. Call `WebElement.setExpectProvider({ expect, softExpect })` once in your test setup. For `@playwright/test`, no configuration is needed.

### Q: What happens if I don't configure the provider?

A: Nothing — for `@playwright/test` there is nothing to configure; assertions work automatically. `setExpectProvider()` is only for custom (non-Playwright) frameworks.

### Q: What about deep imports?

A: Use the main entry point (`import { WebElement, $ } from 'playwright-elements'`) — this is where the Playwright fixtures and side effects live. Two subpaths carry no Playwright dependency: `playwright-elements/testids` (the stamp codec, the registry and the runtime stripping helpers) and `playwright-elements/testIds/stamp` (the codec alone). Import either one and you get the ID utilities without the fixtures. `testIds/builder` and `testIds/selectors` were removed in 2.0 and are not exported, so an import of them fails at resolution rather than at run time.

---

## Troubleshooting

### Error: "expect is not defined"

**Cause:** You're trying to use `expect` without importing it.

**Solution:** Import `expect` from `@playwright/test`:
```typescript
import { expect } from '@playwright/test';
```

### Tests work locally but fail in CI

**Cause:** The test setup file might not be included in your CI configuration.

**Solution:** Ensure your Playwright test configuration includes the setup file (see your `playwright.config.ts` `webServer`/`projects`/`globalSetup` settings).

---

## Migration Checklist

- [ ] For Playwright Test: No action needed ✅ (assertions work automatically)
- [ ] For Custom matchers: Nothing to do — `expect.extend()` works automatically
- [ ] For Custom frameworks: Optionally configure `WebElement.setExpectProvider()`
- [ ] TestIds: Adopt `sid()` / `factory()` branded types where useful
- [ ] Run tests to verify migration

---

[Go to Main Page >>](./../README.md)
