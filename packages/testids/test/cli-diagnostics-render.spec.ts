/**
 * How a CLI failure reaches a person, and a CI log.
 *
 * The exit code and the code name are asserted against real runs in
 * `cli-diagnostics.spec.ts`; what has never been unit-tested is the shape of the
 * text itself. Three things about it are contract: diagnostics come out sorted
 * and deduplicated in a stable order, an absolute location is shown relative to
 * the project root (a CI log with `/home/runner/work/...` in it is unreadable),
 * and a diagnostic without a location is attributed to the registry rather than
 * printed as `undefined`.
 *
 * Measured against `lib/`, where the CLI runs from.
 */

import { test, expect } from '@playwright/test';
import { Failure, fail, printDiagnostics, sortedDiagnostics, type Diagnostic } from '../lib/cli/diagnostics';

/** Runs a renderer with stderr captured, and returns everything it wrote. */
const captured = (run: () => void): string => {
  const chunks: string[] = [];
  const original = process.stderr.write;
  const replace = process.stderr as unknown as { write: (chunk: string) => boolean };
  replace.write = (chunk: string): boolean => {
    chunks.push(String(chunk));
    return true;
  };
  try {
    run();
  } finally {
    (process.stderr as unknown as { write: typeof original }).write = original;
  }
  return chunks.join('');
};

const diagnostic = (overrides: Partial<Diagnostic> = {}): Diagnostic => ({
  code: 'TEST_CODE',
  location: 'src/a.testids.ts',
  message: 'something is wrong',
  ...overrides,
});

test.describe('failure plumbing', () => {
  test('a Failure carries its diagnostics, status and name', () => {
    const failure = new Failure([diagnostic()], 3);
    expect(failure.name).toBe('Failure');
    expect(failure.status).toBe(3);
    expect(failure.diagnostics).toHaveLength(1);
    expect(failure.message).toBe('something is wrong');
  });

  test('a Failure without diagnostics still has a message and exit 2', () => {
    const failure = new Failure([]);
    expect(failure.message).toBe('generate-registry failed');
    expect(failure.status).toBe(2);
    expect(failure.diagnostics).toEqual([]);
  });

  test('fail() throws one diagnostic with the status it was given', () => {
    let thrown: unknown;
    try {
      fail('OUTPUT_LOCKED', 'src/testIds/registry.generated.ts', 'Another run holds the lock', 3);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Failure);
    const failure = thrown as Failure;
    expect(failure.status).toBe(3);
    expect(failure.diagnostics).toEqual([
      { code: 'OUTPUT_LOCKED', location: 'src/testIds/registry.generated.ts', message: 'Another run holds the lock' },
    ]);
  });

  test('fail() defaults to exit 2', () => {
    expect(() => fail('ARGUMENTS', 'cli', 'bad flag')).toThrow(Failure);
    try {
      fail('ARGUMENTS', 'cli', 'bad flag');
    } catch (error) {
      expect((error as Failure).status).toBe(2);
    }
  });
});

test.describe('ordering', () => {
  test('sorts by location, then code, then message', () => {
    const sorted = sortedDiagnostics([
      diagnostic({ code: 'B_CODE', message: 'b' }),
      diagnostic({ code: 'A_CODE', message: 'second' }),
      diagnostic({ code: 'A_CODE', message: 'first' }),
      diagnostic({ code: 'A_CODE', location: 'src/z.testids.ts', message: 'z' }),
    ]);
    expect(sorted.map((entry) => `${entry.location ?? '-'} ${entry.code} ${entry.message}`)).toEqual([
      'src/a.testids.ts A_CODE first',
      'src/a.testids.ts A_CODE second',
      'src/a.testids.ts B_CODE b',
      'src/z.testids.ts A_CODE z',
    ]);
  });

  test('a location-less diagnostic sorts before a located one', () => {
    const sorted = sortedDiagnostics([
      diagnostic({ code: 'LOCATED' }),
      diagnostic({ code: 'REGISTRY', location: undefined }),
    ]);
    expect(sorted.map((entry) => entry.code)).toEqual(['REGISTRY', 'LOCATED']);
  });

  test('does not reorder equal entries and leaves the input array alone', () => {
    const input = [diagnostic({ message: 'same' }), diagnostic({ message: 'same' })];
    expect(sortedDiagnostics(input)).toHaveLength(2);
    expect(input).toHaveLength(2);
  });
});

test.describe('text format', () => {
  test('renders one line per diagnostic, with the code in brackets', () => {
    const text = captured(() => printDiagnostics([diagnostic()], 'text', '/project'));
    expect(text).toBe('src/a.testids.ts [TEST_CODE] something is wrong\n');
  });

  test('relativizes an absolute location against the root and normalizes separators', () => {
    const text = captured(() =>
      printDiagnostics([diagnostic({ location: '/project/src/deep/a.testids.ts' })], 'text', '/project'),
    );
    expect(text).toBe('src/deep/a.testids.ts [TEST_CODE] something is wrong\n');
    expect(text).not.toContain('\\');
  });

  test('keeps a location that is already relative', () => {
    const text = captured(() => printDiagnostics([diagnostic({ location: 'src/a.testids.ts' })], 'text', '/project'));
    expect(text).toBe('src/a.testids.ts [TEST_CODE] something is wrong\n');
  });

  test('attributes a location-less diagnostic to the registry', () => {
    const text = captured(() => printDiagnostics([diagnostic({ location: undefined })], 'text', '/project'));
    expect(text).toBe('registry [TEST_CODE] something is wrong\n');
  });

  test('appends the related location of a conflicting declaration', () => {
    const text = captured(() =>
      printDiagnostics([diagnostic({ related: '/project/src/b.testids.ts' })], 'text', '/project'),
    );
    expect(text).toBe('src/a.testids.ts [TEST_CODE] something is wrong (see src/b.testids.ts)\n');
  });

  test('sorts before rendering, so a CI diff is stable', () => {
    const text = captured(() =>
      printDiagnostics(
        [
          diagnostic({ code: 'SECOND', location: 'src/b.testids.ts', message: 'b' }),
          diagnostic({ code: 'FIRST', location: 'src/a.testids.ts', message: 'a' }),
        ],
        'text',
        '/project',
      ),
    );
    expect(text.split('\n').filter(Boolean)).toEqual([
      'src/a.testids.ts [FIRST] a',
      'src/b.testids.ts [SECOND] b',
    ]);
  });
});

test.describe('json format', () => {
  test('writes one JSON array line, sorted', () => {
    const text = captured(() =>
      printDiagnostics(
        [
          diagnostic({ code: 'B', location: 'src/b.testids.ts' }),
          diagnostic({ code: 'A', location: undefined, message: 'no location' }),
        ],
        'json',
        '/project',
      ),
    );
    expect(text.endsWith('\n')).toBe(true);
    expect(text.trimEnd().split('\n')).toHaveLength(1);
    const parsed = JSON.parse(text) as Diagnostic[];
    expect(parsed.map((entry) => entry.code)).toEqual(['A', 'B']);
    // JSON keeps absolute locations: a machine consumer resolves them itself.
    expect(parsed[1].location).toBe('src/b.testids.ts');
  });
});
