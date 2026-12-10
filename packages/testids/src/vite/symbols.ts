/**
 * Canonical symbol resolution (node-only).
 *
 * TypeScript gives an imported binding its own alias symbol in the consuming
 * file, so comparing `checker.getSymbolAtLocation(node) === declarationSymbol`
 * never matches across a module boundary and every cross-file reference becomes
 * invisible. Following `getAliasedSymbol` to the end makes the comparison
 * meaningful for import, re-export and namespace chains alike.
 */

import type { Ts } from '../cli/tsload';

type Symbol = import('typescript').Symbol;

const MAX_HOPS = 8;

export const makeCanonical =
  (ts: Ts, checker: import('typescript').TypeChecker) =>
  (symbol: Symbol | undefined): Symbol | undefined => {
    if (!symbol) return undefined;
    let current: Symbol | undefined = symbol;
    const seen = new Set<Symbol>();
    for (let hop = 0; hop < MAX_HOPS && current; hop++) {
      if (!(current.flags & ts.SymbolFlags.Alias)) return current;
      if (seen.has(current)) return current;
      seen.add(current);
      try {
        current = checker.getAliasedSymbol(current);
      } catch {
        return current;
      }
    }
    return current;
  };
