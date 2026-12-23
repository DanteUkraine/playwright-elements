/**
 * Forwarding components (node-only): the components a project declares as
 * passing a stamp on to the one DOM element they render.
 *
 * A stamp on a component is refused (`MACRO_NON_DOM`) because the analysis
 * cannot see where the attribute lands. A link or an icon button that spreads
 * its props onto an `<a>` or a `<button>` is the common exception, and a
 * project names it once, as `<module>#<export>` (`next/link#default`,
 * `@/ui/IconButton#IconButton`). The entry is resolved through the program the
 * stamp is analyzed with, and a JSX tag matches only when the checker resolves
 * it to the same symbol: a local component that merely shares the name is still
 * a component, exactly as a local `omitTestIdAttribute` is not the helper.
 *
 * The declaration is trusted, not proven: a component that drops the props it
 * receives loses the ID in the E2E lane, which the test that looks for it
 * reports. It also says where the props land, so the analysis judges every
 * other spread on a forwarder as one on a DOM element: in a production build
 * the stamp is gone, and an opaque spread through a component the analysis
 * never reads (`next/link`) would put a caller's attribute on the `<a>`.
 */

import { join } from 'node:path';
import { pathKey } from '../vite/paths';
import type { Diagnostic } from './diagnostics';
import type { Ts } from './tsload';

/** One parsed `<module>#<export>` entry. */
export interface ForwardEntry {
  readonly spelled: string;
  readonly module: string;
  readonly name: string;
}

/** True when the JSX tag is one of the declared forwarding components. */
export type ForwardMatcher = (tagName: import('typescript').JsxTagNameExpression) => boolean;

/**
 * What a module's tags are matched against: the matcher of the program that
 * read it, or `'unread'` when the build names forwarders and no program read
 * the module (no tsconfig includes it), so no tag in it can be resolved.
 */
export type ModuleForward = ForwardMatcher | 'unread';

type Outcome = 'resolved' | 'not-in-program' | 'unresolved' | 'no-export';

/** What one program made of the entries: a matcher, and an outcome per entry. */
export interface ForwardResolution {
  readonly matches: ForwardMatcher;
  readonly outcomes: ReadonlyMap<string, Outcome>;
}

const EXPORT_NAME = /^[A-Za-z_$][\w$]*$/;

/**
 * Parses the entries. A malformed one is an error message, never a guess: an
 * entry with no export name would otherwise admit nothing, and the stamps it was
 * written for would fail as `MACRO_NON_DOM` with a misleading fix.
 */
export function parseForwardEntries(spelled: readonly string[]): { entries: ForwardEntry[]; errors: string[] } {
  const entries: ForwardEntry[] = [];
  const errors: string[] = [];
  for (const entry of spelled) {
    const at = entry.lastIndexOf('#');
    const name = at > 0 ? entry.slice(at + 1) : '';
    if (at <= 0 || !EXPORT_NAME.test(name)) {
      errors.push(
        `the forward entry ${JSON.stringify(entry)} must name a module and one of its exports as "<module>#<export>", e.g. "next/link#default" or "./src/ui/IconButton#IconButton"`,
      );
      continue;
    }
    entries.push({ spelled: entry, module: entry.slice(0, at), name });
  }
  return { entries, errors };
}

/**
 * Resolves every entry through one program. The module is resolved the way the
 * program resolves an import written in a file at the project root, so a
 * relative entry is relative to the root and a `paths` alias works as it does
 * in the sources.
 */
export function resolveForwardEntries(
  ts: Ts,
  program: import('typescript').Program,
  root: string,
  entries: readonly ForwardEntry[],
): ForwardResolution {
  const checker = program.getTypeChecker();
  const unaliased = (symbol: import('typescript').Symbol): import('typescript').Symbol =>
    symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
  const isConst = (declaration: import('typescript').VariableDeclaration): boolean => (ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const) !== 0;
  /** The symbol an expression names: an identifier, or a member, behind parentheses, `as`, `satisfies`, `!` or type arguments (`Link<'/about'>`). */
  const named = (expression: import('typescript').Expression): import('typescript').Symbol | undefined => {
    let value = expression;
    while (
      ts.isParenthesizedExpression(value) ||
      ts.isAsExpression(value) ||
      ts.isSatisfiesExpression(value) ||
      ts.isNonNullExpression(value) ||
      ts.isTypeAssertionExpression(value) ||
      ts.isExpressionWithTypeArguments(value)
    ) {
      value = value.expression;
    }
    if (ts.isIdentifier(value)) return checker.getSymbolAtLocation(value);
    return ts.isPropertyAccessExpression(value) ? checker.getSymbolAtLocation(value.name) : undefined;
  };
  /**
   * The component a declaration holds: a `const` that copies it (`const L = Link`,
   * `const L = ui.Link`) or destructures it (`const { Link: L } = ui`), or an
   * object literal's property (`{ Link }`, `{ nav: Link }`). Undefined otherwise.
   */
  const copied = (symbol: import('typescript').Symbol): import('typescript').Symbol | undefined => {
    const declaration = symbol.valueDeclaration;
    if (!declaration) return undefined;
    if (ts.isShorthandPropertyAssignment(declaration)) return checker.getShorthandAssignmentValueSymbol(declaration);
    if (ts.isPropertyAssignment(declaration)) return named(declaration.initializer);
    if (ts.isBindingElement(declaration)) {
      const holder = declaration.parent.parent;
      if (!ts.isObjectBindingPattern(declaration.parent) || declaration.dotDotDotToken || !ts.isVariableDeclaration(holder) || !holder.initializer || !isConst(holder)) return undefined;
      const key = declaration.propertyName ?? declaration.name;
      if (!ts.isIdentifier(key) && !ts.isStringLiteral(key)) return undefined;
      return checker.getPropertyOfType(checker.getTypeAtLocation(holder.initializer), key.text);
    }
    return ts.isVariableDeclaration(declaration) && declaration.initializer && isConst(declaration) ? named(declaration.initializer) : undefined;
  };
  // An entry names a component, and a `const` that copies it is that component.
  const final = (symbol: import('typescript').Symbol): import('typescript').Symbol => {
    const seen = new Set<import('typescript').Symbol>();
    let current = unaliased(symbol);
    for (let next = copied(current); next && !seen.has(current); next = copied(current)) {
      seen.add(current);
      current = unaliased(next);
    }
    return current;
  };
  const targets = new Set<import('typescript').Symbol>();
  const targetTypes = new Set<import('typescript').Type>();
  const outcomes = new Map<string, Outcome>();
  const containing = join(root, '__playwright_elements_forward__.ts');
  // The resolver may spell a file through a symlink the program does not (a
  // temp dir under `/var` on macOS, a pnpm store link): compare canonical keys.
  let byKey: Map<string, import('typescript').SourceFile> | undefined;
  const sourceFileOf = (file: string): import('typescript').SourceFile | undefined =>
    program.getSourceFile(file) ??
    (byKey ??= new Map(program.getSourceFiles().map((sourceFile) => [pathKey(sourceFile.fileName), sourceFile]))).get(pathKey(file));
  /** Registers the entry's export of one resolved module as the component. */
  const outcomeOf = (entry: ForwardEntry, file: string): Outcome => {
    const sourceFile = sourceFileOf(file);
    const moduleSymbol = sourceFile ? checker.getSymbolAtLocation(sourceFile) : undefined;
    if (!sourceFile || !moduleSymbol) return 'not-in-program';
    const exported =
      checker.tryGetMemberInModuleExports(entry.name, moduleSymbol) ??
      // `import X from` an `export =` module binds the assigned value.
      (entry.name === 'default' ? moduleSymbol.exports?.get(ts.escapeLeadingUnderscores('export=')) : undefined);
    if (!exported) return 'no-export';
    const target = final(exported);
    targets.add(target);
    // The entry's own type, and that of each `const` it copies on the way (`export const Link: FC<LinkProps> = NextLink`).
    const along = [unaliased(exported)];
    for (let next = copied(along[along.length - 1]); next && !along.includes(unaliased(next)); next = copied(along[along.length - 1])) along.push(unaliased(next));
    for (const symbol of new Set([...along, target])) {
      const type = checker.getTypeOfSymbolAtLocation(symbol, symbol.valueDeclaration ?? sourceFile);
      // `any`, `unknown` or a primitive would match unrelated tags; an object, union or intersection type is the component's.
      if (type.flags & (ts.TypeFlags.Object | ts.TypeFlags.Union | ts.TypeFlags.Intersection)) targetTypes.add(type);
      // TypeScript flattens a union that includes this one, and may reduce a member away: each member counts alone.
      if (type.isUnion()) for (const member of type.types) if (member.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection)) targetTypes.add(member);
    }
    return 'resolved';
  };
  const resolve = (entry: ForwardEntry, mode: typeof ts.ModuleKind.ESNext | undefined): string | undefined =>
    ts.resolveModuleName(entry.module, containing, program.getCompilerOptions(), ts.sys, undefined, undefined, mode).resolvedModule?.resolvedFileName;
  for (const entry of entries) {
    const file = resolve(entry, undefined);
    let outcome: Outcome = file === undefined ? 'unresolved' : outcomeOf(entry, file);
    // Under node16 and nodenext a package can give ESM modules a declaration of their own: where the program has it with the export, it is the component too.
    const esm = resolve(entry, ts.ModuleKind.ESNext);
    if (esm !== undefined && esm !== file && outcomeOf(entry, esm) === 'resolved') outcome = 'resolved';
    outcomes.set(entry.spelled, outcome);
  }
  /**
   * A tag whose type is, as TypeScript represents it, a declared component's
   * own (or, for one typed as a union, any member of it), or a union that
   * includes it, holds that component: a `let` copy, a holder typed `typeof
   * Link`, an element access, a class member, a default export of an
   * expression. Another spelling of the type (`FC<P>` for `FunctionComponent<P>`),
   * a type parameter and `any` are other types.
   */
  const hasTargetType = (tagName: import('typescript').Expression): boolean => {
    const type = checker.getTypeAtLocation(tagName);
    return targetTypes.has(type) || (type.isUnion() && type.types.some((member) => targetTypes.has(member)));
  };
  const matches: ForwardMatcher = (tagName) => {
    if (!targets.size || !(ts.isIdentifier(tagName) || ts.isPropertyAccessExpression(tagName))) return false;
    const symbol = checker.getSymbolAtLocation(ts.isPropertyAccessExpression(tagName) ? tagName.name : tagName);
    return (symbol !== undefined && targets.has(final(symbol))) || hasTargetType(tagName);
  };
  return { matches, outcomes };
}

/**
 * The entries the project cannot resolve, as `UNRESOLVED_FORWARD`. An entry is
 * judged over every program: a module that one subproject never imports is not
 * an error, a module no program can resolve and an export the module lacks are.
 */
export function unresolvedForwardDiagnostics(
  entries: readonly ForwardEntry[],
  resolutions: readonly ForwardResolution[],
  root: string,
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  for (const entry of entries) {
    const outcomes = resolutions.map((resolution) => resolution.outcomes.get(entry.spelled));
    if (outcomes.includes('no-export')) {
      diagnostics.push({
        code: 'UNRESOLVED_FORWARD',
        location: 'forward',
        message: `the forward entry ${JSON.stringify(entry.spelled)} names ${JSON.stringify(entry.name)}, which the module ${JSON.stringify(entry.module)} does not export; name the export the component is imported as ("default" for a default export)`,
      });
    } else if (outcomes.length > 0 && outcomes.every((outcome) => outcome === 'unresolved')) {
      diagnostics.push({
        code: 'UNRESOLVED_FORWARD',
        location: 'forward',
        message: `the forward entry ${JSON.stringify(entry.spelled)} names the module ${JSON.stringify(entry.module)}, which cannot be resolved from ${JSON.stringify(root)}; spell it as an import written in a file at the project root would`,
      });
    }
  }
  return diagnostics;
}
