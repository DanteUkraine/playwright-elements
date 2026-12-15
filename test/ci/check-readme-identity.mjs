#!/usr/bin/env node
/**
 * The package README is the contract, and the contract does not change by
 * accident.
 *
 * Two modes:
 *
 *   node test/ci/check-readme-identity.mjs            # README vs the snapshot
 *   node test/ci/check-readme-identity.mjs <brief>    # README vs a brief file
 *
 * The first is the gate: `packages/testids/test/readme.contract.md` is the
 * frozen text, so an edit to the README without the same edit to the snapshot
 * fails CI and shows up in the diff as a contract change. The second is the
 * settling command from the brief: point it at the document that carries the
 * Appendix A markers and it answers `identical` or `DIFFERS`.
 *
 * Prints `identical` and exits 0, or prints `DIFFERS` and exits 1.
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const README = resolve(here, '../../packages/testids/README.md');
const SNAPSHOT = resolve(here, '../../packages/testids/test/readme.contract.md');

const BEGIN = '<!-- ' + 'BEGIN APPENDIX A -->';
const END = '<!-- ' + 'END APPENDIX A -->';

/** The contract body a brief carries between the markers; a bare file is all body. */
const bodyOf = (text) => {
  const start = text.indexOf(BEGIN);
  if (start === -1) return text;
  const from = start + BEGIN.length;
  return text.slice(from, text.indexOf(END, from));
};

/** Trailing whitespace and blank edges are formatting; the text is the contract. */
const norm = (text) => text.replace(/^\n+/, '').replace(/\n+$/, '');

const brief = process.argv[2];
const expected = brief ? bodyOf(readFileSync(brief, 'utf8')) : readFileSync(SNAPSHOT, 'utf8');
const actual = readFileSync(README, 'utf8');

if (norm(expected) === norm(actual)) {
  console.log('identical');
} else {
  console.log('DIFFERS');
  process.exit(1);
}
