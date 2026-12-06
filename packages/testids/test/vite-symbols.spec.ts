/**
 * Unit contract of canonical symbol resolution.
 *
 * An imported binding gets its own alias symbol in the consuming file, so a
 * plain identity check silently sees no cross-file reference at all - the
 * defect class behind "the declaration was removed while the UI still read it".
 * These cases pin how far the alias chain is followed and what happens when it
 * cannot be followed.
 *
 * Measured against `lib/`, where the adapter ships and where check-coverage.sh
 * looks for it.
 */

import { test, expect } from '@playwright/test';
import * as ts from 'typescript';
import { makeCanonical } from '../lib/vite/symbols';

const ALIAS = ts.SymbolFlags.Alias;
const VARIABLE = ts.SymbolFlags.Variable;

const symbol = (flags: number): ts.Symbol => ({ flags }) as ts.Symbol;

/** A checker whose alias table is the graph under test. */
const checkerWith = (aliasOf: ReadonlyMap<ts.Symbol, ts.Symbol>): ts.TypeChecker =>
  ({
    getAliasedSymbol: (input: ts.Symbol) => {
      const next = aliasOf.get(input);
      if (!next) throw new Error('not an alias');
      return next;
    },
  }) as unknown as ts.TypeChecker;

const chain = (length: number): ts.Symbol[] => Array.from({ length }, () => symbol(ALIAS));

test.describe('makeCanonical', () => {
  test('an absent symbol stays absent', () => {
    const canonical = makeCanonical(ts, checkerWith(new Map()));
    expect(canonical(undefined)).toBeUndefined();
  });

  test('a real declaration is returned unchanged', () => {
    const declaration = symbol(VARIABLE);
    const canonical = makeCanonical(ts, checkerWith(new Map()));
    expect(canonical(declaration)).toBe(declaration);
  });

  test('an import chain resolves to the declaring symbol', () => {
    const declared = symbol(VARIABLE);
    const imported = symbol(ALIAS);
    const reexported = symbol(ALIAS);
    const canonical = makeCanonical(
      ts,
      checkerWith(
        new Map([
          [imported, declared],
          [reexported, imported],
        ]),
      ),
    );
    expect(canonical(reexported)).toBe(declared);
  });

  test('a cyclic alias chain terminates instead of hanging', () => {
    const a = symbol(ALIAS);
    const b = symbol(ALIAS);
    const canonical = makeCanonical(
      ts,
      checkerWith(
        new Map([
          [a, b],
          [b, a],
        ]),
      ),
    );
    expect(canonical(a)).toBe(a);
  });

  test('the hop limit bounds a pathological chain', () => {
    const symbols = chain(12);
    const aliasOf = new Map<ts.Symbol, ts.Symbol>();
    for (let index = 0; index < symbols.length - 1; index++) aliasOf.set(symbols[index], symbols[index + 1]);
    const canonical = makeCanonical(ts, checkerWith(aliasOf));
    // Eight hops is the documented bound; the ninth link is not followed.
    expect(canonical(symbols[0])).toBe(symbols[8]);
  });

  test('an unresolvable alias falls back to the symbol itself', () => {
    const orphan = symbol(ALIAS);
    const canonical = makeCanonical(ts, checkerWith(new Map()));
    expect(canonical(orphan)).toBe(orphan);
  });
});
