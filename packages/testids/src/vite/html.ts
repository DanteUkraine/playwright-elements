/**
 * HTML reading for the strict adapter (node-only).
 *
 * The entry scan and the attribute scans read HTML as HTML, not as characters:
 * a comment is not markup, the content of a raw-text element is text, a quoted
 * attribute value is not a name, and names are ASCII case-insensitive.
 * Character references are decoded in attribute VALUES (`/extra/side&period;ts`
 * loads `/extra/side.ts`) but NOT in names: the tokenizer decodes entities in
 * values only, so `data-test&#105;d` stays the literal name `data-test&#105;d`
 * and is not the policed attribute. The parser follows the HTML tokenizer far
 * enough for these decisions: tags, quoted values, comments, doctype/PI,
 * raw-text elements with their exact end tags, and the foreign-content
 * (SVG/MathML) roots where raw-text rules stop.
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

const HTML_NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
  // The punctuation a URL in an attribute value can spell as a reference.
  period: '.',
  colon: ':',
  sol: '/',
  semi: ';',
  comma: ',',
  equals: '=',
  num: '#',
  percnt: '%',
  plus: '+',
  quest: '?',
  ast: '*',
  midast: '*',
  commat: '@',
  excl: '!',
  hyphen: '-',
  minus: '\u2212',
  lowbar: '_',
};

/**
 * Decodes the character references a browser decodes in an attribute VALUE:
 * numeric (`&#46;`, `&#x2E;`) and the common named ones. A `src` written as
 * `/extra/side&period;ts` loads `/extra/side.ts`, so the entry scan has to
 * read the decoded value. Attribute NAMES are deliberately not decoded here:
 * the HTML tokenizer decodes character references in values only, so
 * `data-test&#105;d` is the literal name `data-test&#105;d`, not `data-testid`.
 */
export const decodeHtmlEntities = (text: string): string =>
  text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g, (whole, ref: string) => {
    if (ref[0] === '#') {
      const code = ref[1] === 'x' || ref[1] === 'X' ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return HTML_NAMED_ENTITIES[ref.toLowerCase()] ?? whole;
  });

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

/** The `>` that closes the tag starting at `open`, honoring quoted values (`title="a>b"`). */
export const tagEnd = (text: string, open: number): number => {
  let quote = '';
  for (let index = open + 1; index < text.length; index++) {
    const char = text[index];
    if (quote) {
      if (char === quote) quote = '';
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === '>') return index;
  }
  return text.length;
};

/** The lowercased tag name of the tag starting at `open`. */
export const tagNameAt = (text: string, open: number): string => {
  let index = open + 1;
  const start = index;
  while (index < text.length && !/[\s/>]/.test(text[index])) index++;
  return text.slice(start, index).toLowerCase();
};

/** The attributes of the tag spanning [open, end]: name -> value (first wins), names lowercased. */
export const tagAttrs = (text: string, open: number, end: number): Map<string, string> => {
  const attrs = new Map<string, string>();
  const inner = text.slice(open + 1, end).replace(/^[a-zA-Z][^\s/>]*/, '');
  for (const match of inner.matchAll(/([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
    // Names compare undecoded (the tokenizer decodes values only); values are
    // decoded the way the browser decodes them.
    const name = match[1].toLowerCase();
    if (!attrs.has(name)) attrs.set(name, decodeHtmlEntities(match[2] ?? match[3] ?? match[4] ?? ''));
  }
  return attrs;
};

/**
 * The span of a raw-text element's content: `bodyEnd` is where the matching
 * `</name` (terminated by space, `/` or `>`) starts, `next` is just past that
 * close tag. `<plaintext>` never closes.
 */
export const rawTextSpan = (text: string, name: string, from: number): { bodyEnd: number; next: number } => {
  if (name === 'plaintext') return { bodyEnd: text.length, next: text.length };
  const re = new RegExp(`</${name}(?=[\\s/>]|$)`, 'gi');
  re.lastIndex = from;
  const match = re.exec(text);
  if (!match) return { bodyEnd: text.length, next: text.length };
  const end = tagEnd(text, match.index);
  return { bodyEnd: match.index, next: end >= text.length ? text.length : end + 1 };
};

export interface HtmlScripts {
  /** The `src` of every module script in real markup. */
  readonly srcs: string[];
  /**
   * The bodies of inline module scripts (`<script type="module">…</script>`):
   * Vite bundles them as modules, so their imports join the graph. `start` is
   * the body's offset in the HTML text, for diagnostics with coordinates.
   */
  readonly inlineModules: readonly { body: string; start: number }[];
}

/**
 * The module scripts of an HTML file, read as HTML: a comment is not markup
 * (a commented-out `<script>` never loads), the content of the raw-text
 * elements is text (a `<script>` inside `<textarea>` is a sample, not a tag),
 * and the tag's attributes are parsed as name/value pairs, so text inside a
 * quoted value — `data-note='src="/src/unused.tsx"'` — is a value, not a
 * `src`. Tag and attribute names are any case and the value may be unquoted
 * (`<SCRIPT SRC=/src/main.tsx>` is legal HTML); external URLs are skipped.
 */
export const scanHtmlScripts = (text: string): HtmlScripts => {
  const srcs: string[] = [];
  const inlineModules: { body: string; start: number }[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    const open = text.indexOf('<', cursor);
    if (open === -1) break;
    if (text.startsWith('<!--', open)) {
      const end = text.indexOf('-->', open + 4);
      cursor = end === -1 ? text.length : end + 3;
      continue;
    }
    if (text.startsWith('</', open) || text.startsWith('<!', open) || text.startsWith('<?', open)) {
      cursor = tagEnd(text, open) + 1;
      continue;
    }
    if (!/[a-zA-Z]/.test(text[open + 1] ?? '')) {
      cursor = open + 1;
      continue;
    }
    const name = tagNameAt(text, open);
    const end = tagEnd(text, open);
    const selfClosing = text[end - 1] === '/';
    if (name === 'script' && !selfClosing) {
      const attrs = tagAttrs(text, open, end);
      const typeValue = (attrs.get('type') ?? '').toLowerCase();
      // Only module scripts are bundled; a classic `text/javascript` script
      // is not part of the module graph.
      const isModule = !typeValue || typeValue === 'module';
      const span = rawTextSpan(text, 'script', end + 1);
      if (isModule) {
        const src = attrs.get('src') ?? '';
        if (src && !/^(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(src)) srcs.push(src);
        else if (!src) inlineModules.push({ body: text.slice(end + 1, span.bodyEnd), start: end + 1 });
      }
      cursor = span.next;
      continue;
    }
    if (HTML_RAW_TEXT.has(name) && !selfClosing) {
      cursor = rawTextSpan(text, name, end + 1).next;
      continue;
    }
    cursor = end + 1;
  }
  return { srcs, inlineModules };
};
