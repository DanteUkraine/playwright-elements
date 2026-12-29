/**
 * HTML attribute reading for the strict adapter (node-only).
 *
 * The attribute scan reads HTML as HTML, not as characters: a comment is not
 * markup, the content of a raw-text element is text, a quoted attribute value
 * is not a name, and names are ASCII case-insensitive. Character references are
 * never decoded: the tokenizer decodes them in values only, so
 * `data-test&#105;d` stays the literal name `data-test&#105;d` and is not the
 * policed attribute. The parser follows the HTML tokenizer far enough for these
 * decisions: tags, quoted values, comments, doctype/PI, raw-text elements with
 * their exact end tags, and the foreign-content (SVG/MathML) roots where
 * raw-text rules stop.
 */
export interface HtmlAttributeHit {
  index: number;
  spelling: string;
}

/**
 * Elements whose content the HTML parser reads as TEXT: markup inside them is a
 * sample, not a tree. `<textarea><div data-testid="x"></textarea>` renders a
 * string. `<noscript>` is deliberately NOT here: with scripting enabled the
 * browser parses its content as markup only when scripting is disabled - the
 * strict build scans it, because a no-script client sees real DOM there.
 */
export const HTML_RAW_TEXT = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes', 'plaintext']);

/** Roots of foreign content, and the SVG elements where HTML parsing resumes. */
const FOREIGN_ROOTS = new Set(['svg', 'math']);
const INTEGRATION_POINTS = new Set(['foreignobject', 'desc', 'title']);

const isSpace = (char: string): boolean => char === ' ' || char === '\t' || char === '\n' || char === '\r' || char === '\f';

/**
 * The attribute written in HTML, with the offset of its name.
 *
 * HTML attribute names are ASCII case-insensitive, and a comment or element text
 * can spell the name without carrying an attribute. A substring search gets both
 * wrong: it misses `DATA-TESTID` in the entry (Chromium still reports
 * `data-testid`) and it refuses `<!-- For test IDs, data-testid is assigned by
 * JSX. -->`, a comment with no attribute in it. The scan walks tags, skips
 * comments, declarations and text, and compares names case-insensitively. It
 * follows the parser's namespaces too: inside `<svg>`/`<math>` no element is
 * raw text, and a raw-text element ends only at its own full end-tag name.
 */
export const findHtmlAttribute = (html: string, name: string): HtmlAttributeHit | undefined => {
  const wanted = name.toLowerCase();
  const modeStack: { name: string; foreign: boolean }[] = [];
  const inForeign = (): boolean => modeStack.length > 0 && modeStack[modeStack.length - 1].foreign;
  let cursor = 0;
  while (cursor < html.length) {
    const open = html.indexOf('<', cursor);
    if (open === -1) return undefined;
    if (html.startsWith('<!--', open)) {
      const end = html.indexOf('-->', open + 4);
      if (end === -1) return undefined;
      cursor = end + 3;
      continue;
    }
    if (html.startsWith('</', open)) {
      // A closing tag ends the innermost open mode element with the same name.
      let index = open + 2;
      const nameStart = index;
      while (index < html.length && !isSpace(html[index]) && html[index] !== '/' && html[index] !== '>') index++;
      const closing = html.slice(nameStart, index).toLowerCase();
      const end = html.indexOf('>', index);
      if (end === -1) return undefined;
      cursor = end + 1;
      if (modeStack.length && modeStack[modeStack.length - 1].name === closing) modeStack.pop();
      continue;
    }
    if (html.startsWith('<!', open) || html.startsWith('<?', open)) {
      const end = html.indexOf('>', open);
      if (end === -1) return undefined;
      cursor = end + 1;
      continue;
    }
    // The tag name, then attributes: a name is only a name in the name position,
    // and a quoted value is skipped whole - `title="data-testid is reserved"`
    // spells the attribute without writing one.
    let index = open + 1;
    const nameStart = index;
    while (index < html.length && !isSpace(html[index]) && html[index] !== '/' && html[index] !== '>') index++;
    const tagName = html.slice(nameStart, index).toLowerCase();
    let selfClosing = false;
    while (index < html.length) {
      while (index < html.length && isSpace(html[index])) index++;
      if (html[index] === '>') {
        selfClosing = html[index - 1] === '/';
        index++;
        break;
      }
      if (html[index] === '/') {
        index++;
        continue;
      }
      const attributeStart = index;
      while (index < html.length && !isSpace(html[index]) && html[index] !== '=' && html[index] !== '/' && html[index] !== '>') {
        index++;
      }
      const spelling = html.slice(attributeStart, index);
      // Names compare ASCII case-insensitively WITHOUT entity decoding: the
      // tokenizer decodes character references in values only, so
      // `data-test&#105;d` is the literal name `data-test&#105;d` and Chromium
      // reports exactly that - it is not the policed attribute.
      if (spelling && spelling.toLowerCase() === wanted) return { index: attributeStart, spelling };
      while (index < html.length && isSpace(html[index])) index++;
      if (html[index] !== '=') continue;
      index++;
      while (index < html.length && isSpace(html[index])) index++;
      const quote = html[index];
      if (quote === '"' || quote === "'") {
        index++;
        while (index < html.length && html[index] !== quote) index++;
        index++;
      } else {
        while (index < html.length && !isSpace(html[index]) && html[index] !== '>') index++;
      }
    }
    cursor = index;
    // The mode this tag appeared in decides its own rules: an SVG `<title>` is
    // not the HTML raw-text element, but its content parses with HTML rules.
    const wasForeign = inForeign();
    if (!selfClosing) {
      if (!wasForeign && FOREIGN_ROOTS.has(tagName)) modeStack.push({ name: tagName, foreign: true });
      else if (wasForeign && INTEGRATION_POINTS.has(tagName)) modeStack.push({ name: tagName, foreign: false });
    }
    if (HTML_RAW_TEXT.has(tagName) && !wasForeign) {
      // `<plaintext>` never closes: the rest of the document is text, exactly
      // like the browser's parser treats it.
      if (tagName === 'plaintext') return undefined;
      // The text ends at the matching end tag only: `</textarea` must be followed
      // by whitespace, `/` or `>` - `</textarea-example>` is a different element
      // and leaves the text mode open, exactly like the browser's parser. The
      // search runs on the ORIGINAL text with a case-insensitive pattern:
      // lowercasing the whole document shifts offsets (U+0130 İ lowercases to
      // two code units) and misaligned every position after it.
      const closeRe = new RegExp(`</${tagName}(?=$|[\\s/>])`, 'gi');
      closeRe.lastIndex = cursor;
      const close = closeRe.exec(html);
      if (!close) return undefined;
      cursor = close.index;
    }
  }
  return undefined;
};
