/**
 * Source maps for a transform that edits text in place (node-only).
 *
 * The macro transform deletes a stamp spread or inserts a helper call. When the
 * edit stays inside one line the line numbers survive, and `map: null` is the
 * truth: Vite keeps its own mapping. When an edit removes or adds a newline -
 * a multi-line stamp, or the leading import the E2E lane injects - every later
 * line moves, and `map: null` told the debugger the opposite. This module
 * builds the map for that case: one segment per generated line, pointing at the
 * source line the text came from.
 *
 * Line-accurate, column-zero. A column-precise map would need a segment per
 * token; a wrong column is worse than an imprecise one, and the line is what a
 * stack trace is read for.
 */

/** One text edit: `[start, end)` of the source, and what replaces it. */
export interface SourceEdit {
  readonly start: number;
  readonly end: number;
  readonly replacement?: string;
}

/** A version-3 source map, the shape Rollup and Vite accept. */
export interface LineSourceMap {
  readonly version: 3;
  readonly file?: string;
  readonly sources: readonly string[];
  readonly sourcesContent: readonly string[];
  readonly names: readonly string[];
  readonly mappings: string;
}

const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Base64 VLQ, the encoding a `mappings` string is made of. */
const vlq = (value: number): string => {
  let rest = value < 0 ? (-value << 1) | 1 : value << 1;
  let out = '';
  do {
    let digit = rest & 0x1f;
    rest >>>= 5;
    if (rest > 0) digit |= 0x20;
    out += BASE64[digit];
  } while (rest > 0);
  return out;
};

const lineStartsOf = (text: string): number[] => {
  const starts = [0];
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === '\n') starts.push(index + 1);
  }
  return starts;
};

/** The 0-based line a character offset sits on. */
const lineOf = (starts: readonly number[], offset: number): number => {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (starts[middle] <= offset) low = middle;
    else high = middle - 1;
  }
  return low;
};

const newlines = (text: string): number => {
  let count = 0;
  for (const char of text) if (char === '\n') count += 1;
  return count;
};

/** Generated offset of every source anchor, in ascending order. */
interface Anchor {
  readonly generated: number;
  readonly original: number;
  /** The anchor is inserted text: every offset in it belongs to `original`'s line. */
  readonly insertion: boolean;
}

const anchorsOf = (edits: readonly SourceEdit[]): Anchor[] => {
  const sorted = [...edits].sort((a, b) => a.start - b.start);
  const anchors: Anchor[] = [];
  let cursor = 0;
  let generated = 0;
  for (const edit of sorted) {
    anchors.push({ generated, original: cursor, insertion: false });
    generated += edit.start - cursor;
    const replacement = edit.replacement ?? '';
    anchors.push({ generated, original: edit.start, insertion: replacement.length > 0 });
    generated += replacement.length;
    cursor = edit.end;
  }
  anchors.push({ generated, original: cursor, insertion: false });
  return anchors;
};

/**
 * The map for `output`, or null when the edits do not move a line: `null` says
 * "the line numbers are the source's", which is only true when they are.
 */
export function lineShiftMap(source: string, output: string, edits: readonly SourceEdit[], file: string): LineSourceMap | null {
  if (!edits.length) return null;
  const moves = edits.some((edit) => newlines(edit.replacement ?? '') !== newlines(source.slice(edit.start, edit.end)));
  if (!moves) return null;

  const sourceLines = lineStartsOf(source);
  const outputLines = lineStartsOf(output);
  const anchors = anchorsOf(edits);
  const mappings: string[] = [];
  let previousSourceLine = 0;
  for (let line = 0; line < outputLines.length; line += 1) {
    const at = outputLines[line];
    let pick = anchors[0];
    for (const anchor of anchors) {
      if (anchor.generated > at) break;
      pick = anchor;
    }
    // Inserted text has no original offset of its own: it belongs to the line
    // the edit was made on, so the whole insertion maps there.
    const originalOffset = pick.insertion ? pick.original : Math.min(source.length, pick.original + (at - pick.generated));
    const sourceLine = lineOf(sourceLines, originalOffset);
    mappings.push(`${vlq(0)}${vlq(0)}${vlq(sourceLine - previousSourceLine)}${vlq(0)}`);
    previousSourceLine = sourceLine;
  }
  return {
    version: 3,
    file,
    sources: [file],
    sourcesContent: [source],
    names: [],
    mappings: mappings.join(';'),
  };
}
