/**
 * `findHtmlAttribute`, as a unit.
 *
 * Every rule in `src/vite/html.ts` is a decision the strict build makes about
 * real markup, and until this spec they were only reachable through a `vite
 * build` in a child process, where the dump cannot attribute a line to the
 * file. So the rules were asserted nowhere in process: a comment that mentions
 * the attribute, a quoted value that spells it, an entity in a NAME (which the
 * tokenizer does not decode) and a raw-text element that only ends at its own
 * full end tag are all what separates a refusal from a false positive, and the
 * failures they prevent are silent.
 *
 * These tests are the parser's contract in isolation: strings in, offsets out.
 * No bundler, no fixture, no build.
 */

import { test, expect } from '@playwright/test';
import { HTML_RAW_TEXT, findHtmlAttribute } from '../src/vite/html';

test.describe('findHtmlAttribute reads markup as markup', () => {
  test('an attribute is found with the offset of its name', () => {
    expect(findHtmlAttribute('<div data-testid="x">', 'data-testid')).toEqual({
      index: 5,
      spelling: 'data-testid',
    });
  });

  test('names compare ASCII case-insensitively, and the spelling is reported', () => {
    expect(findHtmlAttribute('<DIV DATA-TESTID="x">', 'data-testid')?.spelling).toBe('DATA-TESTID');
    expect(findHtmlAttribute('<div data-testid>', 'DATA-TESTID')?.spelling).toBe('data-testid');
  });

  test('a comment is not markup, so a name inside one is not an attribute', () => {
    expect(findHtmlAttribute('<!-- For test IDs, data-testid is assigned by JSX. -->', 'data-testid')).toBeUndefined();
    expect(findHtmlAttribute('<!-- data-testid --><div data-testid="x">', 'data-testid')?.spelling).toBe('data-testid');
  });

  test('an unterminated comment or tag leaves no attribute to find', () => {
    expect(findHtmlAttribute('<!-- data-testid', 'data-testid')).toBeUndefined();
    expect(findHtmlAttribute('<div data-testid="x"', 'data-testid')).toBeDefined();
    expect(findHtmlAttribute('<div><span', 'data-testid')).toBeUndefined();
  });

  test('a quoted value that spells the name is a value, not an attribute', () => {
    expect(findHtmlAttribute('<div title="data-testid is reserved">', 'data-testid')).toBeUndefined();
    expect(findHtmlAttribute("<div title='data-testid'>", 'data-testid')).toBeUndefined();
  });

  test('an entity in a NAME is not decoded, so it is not the policed attribute', () => {
    // The tokenizer decodes character references in values only. Chromium
    // reports the literal name, and so must the scan.
    expect(findHtmlAttribute('<div data-test&#105;d="x">', 'data-testid')).toBeUndefined();
    expect(findHtmlAttribute('<div data-test&#x69;d="x">', 'data-testid')).toBeUndefined();
  });

  test('the content of a raw-text element is text, so a tag inside it is a sample', () => {
    expect(findHtmlAttribute('<textarea><div data-testid="x"></textarea>', 'data-testid')).toBeUndefined();
    expect(findHtmlAttribute('<script>el.innerHTML = "<b data-testid=a>"</script>', 'data-testid')).toBeUndefined();
  });

  test('a raw-text element ends only at its own full end tag', () => {
    // `</textarea-example>` is a different element: the text mode stays open,
    // exactly as the browser's parser reads it.
    expect(findHtmlAttribute('<textarea></textarea-example><div data-testid="x">', 'data-testid')).toBeUndefined();
    expect(findHtmlAttribute('<textarea></textarea><div data-testid="x">', 'data-testid')?.spelling).toBe('data-testid');
  });

  test('plaintext never closes, so nothing after it is markup', () => {
    expect(findHtmlAttribute('<plaintext><div data-testid="x">', 'data-testid')).toBeUndefined();
  });

  test('inside foreign content no element is raw text', () => {
    // `<style>` is raw text in HTML and an ordinary element in SVG: the same
    // markup, two answers, decided by the mode stack.
    expect(findHtmlAttribute('<style><i data-testid="x"></style>', 'data-testid')).toBeUndefined();
    expect(findHtmlAttribute('<svg><style><i data-testid="x"></style></svg>', 'data-testid')?.spelling).toBe(
      'data-testid',
    );
  });

  test('an integration point inside foreign content parses with HTML rules again', () => {
    expect(findHtmlAttribute('<svg><foreignObject><div data-testid="x"></div></foreignObject></svg>', 'data-testid')?.spelling).toBe(
      'data-testid',
    );
    // An SVG `<title>` is not the HTML raw-text element, so its content is markup.
    expect(findHtmlAttribute('<svg><title><div data-testid="x"></div></title></svg>', 'data-testid')?.spelling).toBe(
      'data-testid',
    );
  });

  test('a declaration or a processing instruction is skipped whole', () => {
    expect(findHtmlAttribute('<!doctype html><div data-testid="x">', 'data-testid')?.spelling).toBe('data-testid');
    expect(findHtmlAttribute('<?xml version="1.0"?><div data-testid="x">', 'data-testid')?.spelling).toBe(
      'data-testid',
    );
  });

  test('an unquoted value ends at whitespace, not at the next name', () => {
    // `id=x` has no quotes, so the value is consumed by its own rule; the
    // attribute after it is still read.
    expect(findHtmlAttribute('<div id=x data-testid="y">', 'data-testid')?.spelling).toBe('data-testid');
    expect(findHtmlAttribute('<div id=x data-testid=y>', 'data-testid')?.spelling).toBe('data-testid');
  });

  test('a self-closing foreign root does not open a mode', () => {
    expect(findHtmlAttribute('<svg/><div data-testid="x">', 'data-testid')?.spelling).toBe('data-testid');
  });

  test('a closing tag pops only the mode it names', () => {
    // `</div>` names no open mode, so the SVG mode stays open and `<rect>` is
    // still foreign content - which is why the attribute after it is read.
    expect(findHtmlAttribute('<svg></div><rect data-testid="x"></svg>', 'data-testid')?.spelling).toBe('data-testid');
  });

  test('the raw-text element set is the parser set, script and style included', () => {
    expect(HTML_RAW_TEXT.has('script')).toBe(true);
    expect(HTML_RAW_TEXT.has('textarea')).toBe(true);
    expect(HTML_RAW_TEXT.has('plaintext')).toBe(true);
    expect(HTML_RAW_TEXT.has('noscript')).toBe(false);
    expect(HTML_RAW_TEXT.has('div')).toBe(false);
  });
});
