/**
 * Selector builders must produce CSS every engine accepts — in Chromium,
 * Firefox and WebKit alike.
 *
 * A test ID value may legally contain a newline (a static `value` or a key
 * segment with `\n`); a raw control character inside a CSS string makes
 * `querySelector` throw a SyntaxError in every engine while the attribute
 * value itself is fine. `quote` therefore hex-escapes control characters; this
 * spec proves the escaped selector parses and matches the exact attribute in a
 * real browser.
 *
 * U+0000 is the exception: a `\00` hex escape decodes to U+FFFD per the CSS
 * spec in all three engines, so the old spelling produced a selector that
 * matched the WRONG element (the U+FFFD one). `quote` now throws on NUL; this
 * spec pins both sides — the engine behaviour that makes NUL unselectable and
 * the explicit rejection — plus a positive U+FFFD control that still matches
 * exactly its own element.
 */

import { test, expect, chromium, firefox, webkit, type Browser, type BrowserType } from '@playwright/test';
import { testIdSelector, testIdPrefixSelector } from '../src/selectors';
import { factory, sid } from '../src/builder';

const BROWSERS: [string, BrowserType<Browser>][] = [
  ['chromium', chromium],
  ['firefox', firefox],
  ['webkit', webkit],
];

for (const [name, type] of BROWSERS) {
  test.describe(`engine: ${name}`, () => {
    let browser: Browser;

    test.beforeAll(async () => {
      browser = await type.launch();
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

    test('U+0000 cannot be selected in this engine, so the builder rejects it explicitly', async () => {
      const page = await browser.newPage();
      try {
        // setAttribute keeps U+0000 in the attribute (only the HTML parser folds
        // it to U+FFFD), so two elements can differ by exactly these characters.
        await page.setContent('<div id="nul"></div><div id="fffd"></div>');
        await page.evaluate(() => {
          document.getElementById('nul')!.setAttribute('data-testid', 'a\0b');
          document.getElementById('fffd')!.setAttribute('data-testid', 'a\uFFFDb');
        });
        // Engine fact: the `\00 ` escape decodes to U+FFFD, so the naive escaped
        // selector matches the FFFD element, not the NUL one.
        const wrongMatch = await page.evaluate(() => {
          const found = document.querySelector('[data-testid="a\\00 b"]');
          return found ? found.id : null;
        });
        expect(wrongMatch).toBe('fffd');
        // The builder refuses the value instead of emitting that selector.
        expect(() => testIdSelector('a\0b')).toThrow(/U\+0000/);
        // Positive control: the U+FFFD value is selectable and matches exactly
        // its own element, not the NUL one.
        const selector = testIdSelector('a\uFFFDb');
        const matched = await page.evaluate(
          ([sel]) => {
            const found = document.querySelector(sel);
            return found ? found.id : null;
          },
          [selector],
        );
        expect(matched).toBe('fffd');
      } finally {
        await page.close();
      }
    });
  });
}
