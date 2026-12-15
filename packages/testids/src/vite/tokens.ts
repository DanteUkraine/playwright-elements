import { STAMP_KEY_SEPARATOR, STAMP_VALUE_PREFIX } from '../stamp';

const PATH_CHARACTER = /[a-zA-Z0-9.]/;

/**
 * Finds planned-for-removal stamp values in emitted text, in one pass over the
 * text however many values there are.
 *
 * Every token is the value prefix, a path, and for a keyed stamp the separator,
 * so a token can only start where the prefix does. The answer is the one
 * `tokens.filter((token) => text.includes(token))` gives.
 */
export const tokenScanner = (tokens: ReadonlySet<string>): ((text: string) => string[]) => {
  let longest = 0;
  for (const token of tokens) longest = Math.max(longest, token.length);
  return (text) => {
    const found = new Set<string>();
    for (let at = text.indexOf(STAMP_VALUE_PREFIX); at !== -1; at = text.indexOf(STAMP_VALUE_PREFIX, at + 1)) {
      const limit = Math.min(text.length, at + longest);
      let end = at + STAMP_VALUE_PREFIX.length;
      for (; end < limit && PATH_CHARACTER.test(text[end]); end += 1) {
        const value = text.slice(at, end + 1);
        if (tokens.has(value)) found.add(value);
      }
      if (text[end] === STAMP_KEY_SEPARATOR) {
        const value = text.slice(at, end + 1);
        if (tokens.has(value)) found.add(value);
      }
    }
    return found.size === 0 ? [] : [...tokens].filter((token) => found.has(token));
  };
};
