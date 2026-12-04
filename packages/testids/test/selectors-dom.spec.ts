/**
 * Selector builders must produce CSS every engine accepts.
 *
 * A test ID value may legally contain a newline (a static `value` or a key
 * segment with `\n`); a raw control character inside a CSS string makes
 * `querySelector` throw a SyntaxError in Chromium, Firefox and WebKit, while
 * the attribute value itself is fine. `quote` therefore hex-escapes control
 * characters; this spec proves the escaped selector parses and matches the
 * exact attribute in a real browser.
 */

import { test, expect, chromium, type Browser } from '@playwright/test';
import { testIdSelector, testIdPrefixSelector } from '../src/selectors';
import { factory, sid } from '../src/builder';

let browser: Browser;

test.beforeAll(async () => {
  browser = await chromium.launch();
});

test.afterAll(async () => {
  await browser?.close();
});

test('a selector for an ID containing a newline parses and matches the exact attribute', async () => {
  const page = await browser.newPage();
  try {
    await page.setContent('<div id="target" data-testid="a\nb">x</div><div id="other" data-testid="a b">y</div>');
    const id = sid('a\nb');
    const selector = testIdSelector(id);
    // No SyntaxError, and it matches exactly the newline attribute, not "a b".
    const matched = await page.evaluate(
      ([sel]) => {
        const found = document.querySelector(sel);
        return found ? found.id : null;
      },
      [selector],
    );
    expect(matched).toBe('target');
    // A factory key with a newline works through the prefix/exact pair too.
    const retry = factory('app-retry');
    const exact = await page.evaluate(
      ([sel]) => document.querySelector(sel) !== null,
      [testIdSelector(retry('k\n1'))],
    );
    expect(exact).toBe(false); // no such attribute in this page - but the selector parsed
    const prefix = await page.evaluate(
      ([sel]) => {
        try {
          return document.querySelectorAll(sel).length;
        } catch {
          return -1;
        }
      },
      [testIdPrefixSelector(factory('app-retry'))],
    );
    expect(prefix).toBe(0);
  } finally {
    await page.close();
  }
});
