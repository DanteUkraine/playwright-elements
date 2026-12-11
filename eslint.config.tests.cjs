/** @type {import('eslint').Linter.FlatConfig} */
const js = require('@eslint/js');
const globals = require('globals');
const tseslint = require('@typescript-eslint/eslint-plugin');
const tseslintParser = require('@typescript-eslint/parser');
const playwright = require('eslint-plugin-playwright');

// ESLint 10.x Flat Config for Test Files
// Used by: npm run lint:tests

module.exports = [
  js.configs.recommended,
  
  // Ignore non-test files
  {
    ignores: [
      '**/node_modules/**',
      '**/lib/**',
      '**/src/**',
      'eslint.config.*.cjs',
      '**/playwright-report/**',
      '**/test-results/**',
      '**/reports/**',
      '**/logs/**',
    ],
  },

  // Fixture sources are deliberately broken examples: a raw data-testid, an
  // opaque spread and a hand-written write are the point of those fixtures.
  {
    ignores: ['**/fixtures/**'],
  },

  // Test files config - relaxed rules with Playwright plugin
  {
    files: [
      'test/**/*.ts',
      'test/**/*.spec.playwright.ts',
      'integration.tests/**/*.ts',
      // The package suite is the most important one in the repository; it used
      // to be outside every lint config.
      'packages/testids/test/**/*.ts',
    ],
    languageOptions: {
      globals: {
        ...globals.node,
        ...globals.browser,
      },
      parser: tseslintParser,
      parserOptions: {
        ecmaVersion: 'latest',
        sourceType: 'module',
      },
    },
    plugins: {
      '@typescript-eslint': tseslint,
      playwright: playwright,
    },
    settings: {
      playwright: {
        globalAliases: {
          test: ['test', 'baseTest'],
          expect: ['expect']
        }
      }
    },
    rules: {
      // TypeScript already resolves identifiers; `no-undef` only gets in the way
      // of type-only namespaces such as NodeJS.ProcessEnv.
      'no-undef': 'off',
      'no-empty-pattern': 'off',
      'no-unused-vars': 'off',
      '@typescript-eslint/no-unused-vars': ['off'],
      'playwright/missing-playwright-await': 'error',
      'playwright/no-wait-for-timeout': 'error',
      'playwright/no-force-option': 'error',
      'playwright/no-page-pause': 'error',
      'playwright/no-focused-test': 'error',
      'playwright/valid-describe-callback': 'error',
      'playwright/max-nested-describe': 'error',
      'playwright/no-wait-for-selector': 'error',
      'playwright/consistent-spacing-between-blocks': 'error',
      'playwright/prefer-web-first-assertions': 'error',
      'playwright/no-wait-for-navigation': 'error',
      'playwright/expect-expect': 'error',
      'playwright/no-conditional-expect': 'error',
      'playwright/no-conditional-in-test': 'error',
      'playwright/valid-expect': 'error',
      'playwright/no-duplicate-hooks': 'error',
      'playwright/no-duplicate-slow': 'error',
      'playwright/no-nested-step': 'error',
      'playwright/no-networkidle': 'error',
      'playwright/prefer-hooks-in-order': 'error',
      'playwright/prefer-hooks-on-top': 'error',
      'playwright/valid-expect-in-promise': 'error',
      'playwright/valid-title': 'error',
      'playwright/valid-test-tags': 'error',
      'playwright/no-element-handle': 'off',
      'playwright/prefer-get-by-role': 'off',
      // A fixer in eslint-plugin-playwright turns
      // `await expect(await x.getAttribute(...)).toBe(...)` into
      // `await await expect(x).toHaveAttribute(...)`. The code still parses, so
      // only an explicit rule catches it.
      'no-restricted-syntax': ['error', {
        selector: 'AwaitExpression > AwaitExpression',
        message: 'double await: a lint autofix probably rewrote this assertion - review the diff and fix it by hand',
      }],
    },
  },

  // Type-level tests: they exist to be compiled, not run. `tsc` (test:types) is
  // their oracle, so the runtime-assertion rules are false positives there.
  {
    files: ['test/types/**/*.ts'],
    rules: {
      'playwright/expect-expect': 'off',
      'playwright/valid-expect': 'off',
      'playwright/no-conditional-expect': 'off',
      'playwright/prefer-web-first-assertions': 'off',
      'playwright/no-conditional-in-test': 'off',
    },
  },

  // The CI gates are node scripts, not test files: they read dumps and spawn
  // c8, so they need Node's globals rather than the browser ones above.
  {
    files: ['test/ci/**/*.mjs'],
    languageOptions: {
      globals: {
        ...globals.node,
      },
      ecmaVersion: 'latest',
      sourceType: 'module',
    },
  },

  // Special config for test.support.spec - disable valid-expect
  {
    files: ['test/test.support.spec.playwright.ts'],
    rules: {
      'playwright/valid-expect': 'off',
    },
  },

  // Special config for security.contracts.spec - disable valid-expect
  {
    files: ['test/security.contracts.spec.playwright.ts'],
    rules: {
      'playwright/valid-expect': 'off',
    },
  },
];
