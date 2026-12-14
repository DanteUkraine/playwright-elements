/**
 * Safe output writer (node-only).
 *
 * - The output must stay inside the project root, must not be a symlink or a
 *   hardlink to an input, and must be a regular file.
 * - An existing output file must carry the generator ownership header.
 * - `generate` writes via an exclusive lock, a temp file in the same
 *   directory, and an atomic rename; a failure leaves the previous artifact
 *   intact. Identical content is not rewritten (mtime preserved).
 * - `check` is read-only: it creates nothing — no file, directory, or lock —
 *   and exits 1 when the artifact is missing or out of date.
 */

import { Buffer } from 'node:buffer';
import { constants, type Stats } from 'node:fs';
import {
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, relative, sep } from 'node:path';
import process from 'node:process';
import { fail, Failure } from './diagnostics';
import { GENERATOR_HEADER } from './header';

const owned = (text: string): boolean =>
  text.startsWith(GENERATOR_HEADER + '\n') || text.startsWith(GENERATOR_HEADER + '\r\n');

/**
 * The same text with CRLF folded to LF.
 *
 * The writer emits LF and compares bytes, but a checkout with `core.autocrlf`
 * (Git for Windows' default, and no `.gitattributes` can bind a consumer's
 * clone) hands back CRLF. Comparing raw bytes then reports drift on a registry
 * nobody edited - forever, because regenerating writes LF and git rewrites it
 * again. The translation is not an edit, so it is not drift.
 */
const foldEol = (buffer: Buffer): Buffer => Buffer.from(buffer.toString('utf8').replace(/\r\n/g, '\n'), 'utf8');

const fileIdentity = (info: Stats): string => `${info.dev}:${info.ino}`;

const optionalStat = (file: string): Stats | undefined => {
  try {
    return lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
};

const within = (root: string, file: string): boolean => {
  const path = relative(root, file);
  return path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path);
};

function outputPath(root: string, out: string, inputs: ReadonlySet<string>): string {
  const location = relative(root, out).split(sep).join('/');
  const info = optionalStat(out);
  if (info && (!info.isFile() || info.isSymbolicLink() || inputs.has(fileIdentity(info)))) {
    fail('UNSAFE_OUTPUT', location, 'Output is a symlink, an input file, or not a regular file');
  }
  let parent = dirname(out);
  while (!optionalStat(parent)) parent = dirname(parent);
  if (!within(root, realpathSync(parent))) fail('PATH_OUTSIDE_ROOT', location, 'Output resolves outside the project root');
  return location;
}

/**
 * Writes `contents` to `out` atomically, or verifies it in `check` mode.
 * Returns the relative output location.
 */
export function emit(root: string, out: string, inputs: ReadonlySet<string>, contents: string, check: boolean): string {
  const location = outputPath(root, out, inputs);
  const expected = Buffer.from(contents, 'utf8');
  const existingInfo = optionalStat(out);
  const existing = existingInfo && !existingInfo.isSymbolicLink() ? readFileSync(out) : undefined;
  if (existing?.equals(expected) || (existing !== undefined && foldEol(existing).equals(expected))) return location;
  if (check) {
    throw new Failure(
      [{ code: 'OUT_OF_DATE', location, message: 'Registry is out of date or missing. Run generate-registry.' }],
      1,
    );
  }
  if (existing !== undefined && !owned(existing.toString('utf8'))) {
    fail('UNOWNED_OUTPUT', location, 'Existing file has no generator header; choose a new output path');
  }
  const parent = dirname(out);
  mkdirSync(parent, { recursive: true });
  outputPath(root, out, inputs);
  const lock = out + '.lock';
  let fd: number;
  try {
    fd = openSync(lock, 'wx', 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      fail('OUTPUT_LOCKED', location, 'Another run holds the output lock. Remove a stale lock only after checking its owner.', 3);
    }
    throw error;
  }
  let temporary: string | undefined;
  try {
    writeFileSync(fd, String(process.pid) + '\n');
    outputPath(root, out, inputs);
    const currentInfo = optionalStat(out);
    const current = currentInfo && !currentInfo.isSymbolicLink() ? readFileSync(out) : undefined;
    if (current?.equals(expected) || (current !== undefined && foldEol(current).equals(expected))) return location;
    if (current !== undefined && !owned(current.toString('utf8'))) {
      fail('UNOWNED_OUTPUT', location, 'Output changed while generating');
    }
    const temp = lock + '.' + process.pid + '.tmp';
    const writer = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o666);
    temporary = temp;
    try {
      writeFileSync(writer, expected);
    } finally {
      closeSync(writer);
    }
    renameSync(temp, out);
    temporary = undefined;
    return location;
  } finally {
    if (temporary) {
      try {
        unlinkSync(temporary);
      } catch {
        // best effort cleanup
      }
    }
    const identity = fileIdentity(fstatSync(fd));
    closeSync(fd);
    const info = optionalStat(lock);
    if (info && fileIdentity(info) === identity) unlinkSync(lock);
  }
}
