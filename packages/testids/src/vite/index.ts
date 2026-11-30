/**
 * Vite adapter for @playwright-elements/testids (node-only entry point).
 *
 * `testIdsPlugin({ strip: 'strict' })` removes test-ID code from production
 * bundles at the AST level, BEFORE JSX lowering (`enforce: 'pre'`):
 * supported `testIdProps` JSX spreads, `testIdValue` bindings, `defineTestId`
 * / `defineTestIdScope` declarations, and the imports left unused by that.
 * Everything else (onClick, key, ref, ARIA, other spreads, their order) is
 * preserved.
 *
 * Strict contract:
 * - A raw `data-testid` (or configured) attribute, a stamp with a mismatched
 *   attribute, a test ID used in business logic, or an expression with an
 *   unproven side effect FAILS the build with file:line:col diagnostics.
 * - Flag priority matches the runtime emitter: PE_TESTIDS=on keeps the
 *   attributes even in a production build (E2E lane); PE_TESTIDS=off strips
 *   even in dev; otherwise stripping applies to `vite build` only.
 * - Source maps never return removed text: sourcesContent is sanitized in
 *   generateBundle.
 *
 * The whole project is analyzed once (checker-grade symbol resolution, so
 * aliases, namespace imports and re-export chains are recognized, and a
 * shadowed local helper is not). The plugin is typed structurally so this
 * package stays zero-dependency; it is assignable to Vite's `Plugin` type in
 * the consumer project.
 *
 * @packageDocumentation
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import process from 'node:process';
import { makeHelperResolver, unwrapped } from '../cli/resolve';
import { GENERATOR_HEADER } from '../cli/model';
import { loadTypescript, type Ts } from '../cli/tsload';

/** Options for {@link testIdsPlugin}. */
export interface TestIdsPluginOptions {
  /**
   * `strip: 'strict'` removes all supported test-ID code and metadata in
   * build mode and fails on anything it cannot be proven safe to remove.
   */
  readonly strip?: 'strict';
  /** Test ID attribute to police (default `data-testid`). */
  readonly attribute?: string;
}

interface ViteConfigLike {
  root: string;
  command: 'build' | 'serve';
  build?: { sourcemap?: boolean | string };
}

interface HookContext {
  error(error: string | { message: string }): never;
}

interface TransformResult {
  code: string;
  map: null;
}

export interface TestIdsVitePlugin {
  readonly name: string;
  readonly enforce: 'pre';
  apply(config: ViteConfigLike, env: { command: 'build' | 'serve' }): boolean;
  configResolved(config: ViteConfigLike): void;
  buildStart(this: HookContext): Promise<void>;
  transform(this: HookContext, code: string, id: string): Promise<TransformResult | null>;
  generateBundle(this: HookContext, options: unknown, bundle: Record<string, unknown>): void;
  writeBundle(this: HookContext, options: { dir?: string }, bundle: Record<string, unknown>): void;
}

const ATTRIBUTE_RE = /^data-[a-z][a-z0-9_-]*$/;
const SOURCE_RE = /\.[cm]?[jt]sx?$/;

interface Edit {
  start: number;
  end: number;
}

interface PluginError {
  file: string;
  pos: number;
  message: string;
}

interface FileResult {
  code: string | null;
  errors: PluginError[];
}

/**
 * Creates the Vite plugin.
 *
 * @example
 * ```ts
 * import { defineConfig } from 'vite';
 * import react from '@vitejs/plugin-react';
 * import { testIdsPlugin } from '@playwright-elements/testids/vite';
 *
 * export default defineConfig({
 *   plugins: [testIdsPlugin({ strip: 'strict' }), react()],
 * });
 * ```
 */
export const testIdsPlugin = (options: TestIdsPluginOptions = {}): TestIdsVitePlugin => {
  const attribute = options.attribute ?? 'data-testid';
  if (!ATTRIBUTE_RE.test(attribute)) {
    throw new Error(`[playwright-elements/testids] invalid test ID attribute: ${attribute}`);
  }
  const strict = options.strip === 'strict';

  let root = process.cwd();
  let results = new Map<string, FileResult>();

  const analyzeAll = async (viteRoot: string): Promise<void> => {
    const ts: Ts = await loadTypescript();
    root = viteRoot;
    const tsconfig = ts.findConfigFile(viteRoot, ts.sys.fileExists, 'tsconfig.json');
    let compilerOptions: import('typescript').CompilerOptions = {
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      jsx: ts.JsxEmit.Preserve,
      allowJs: true,
      skipLibCheck: true,
    };
    let rootNames: string[] = ts.sys.readDirectory(viteRoot, ['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts', '.mjs', '.cjs'], ['node_modules', 'dist', 'build', 'coverage'], ['**/*']);
    if (tsconfig) {
      const read = ts.readConfigFile(tsconfig, ts.sys.readFile);
      if (!read.error) {
        const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, viteRoot);
        rootNames = parsed.fileNames;
        compilerOptions = { ...compilerOptions, ...parsed.options };
      }
    }
    const files = rootNames
      .map((f) => resolve(f))
      .filter((f) => SOURCE_RE.test(f) && !/\.d\.[cm]?ts$/.test(f) && !f.includes('node_modules'));
    const program = ts.createProgram({ rootNames: files, options: compilerOptions });
    const checker = program.getTypeChecker();
    const resolveHelper = makeHelperResolver(ts, checker);
    const fileSet = new Set(files);
    const sources = new Map<string, import('typescript').SourceFile>();
    for (const f of files) {
      const sf = program.getSourceFile(f);
      if (sf) sources.set(f, sf);
    }

    // Per-file collected state.
    const editsByFile = new Map<string, Edit[]>();
    const consumedByFile = new Map<string, [number, number][]>();
    const errors: PluginError[] = [];
    const removedSymbols = new Set<import('typescript').Symbol>();
    const removedDeclRangesByFile = new Map<string, [number, number][]>();
    const edits = (file: string): Edit[] => {
      let list = editsByFile.get(file);
      if (!list) editsByFile.set(file, (list = []));
      return list;
    };
    const consumed = (file: string): [number, number][] => {
      let list = consumedByFile.get(file);
      if (!list) consumedByFile.set(file, (list = []));
      return list;
    };
    const removedRanges = (file: string): [number, number][] => {
      let list = removedDeclRangesByFile.get(file);
      if (!list) removedDeclRangesByFile.set(file, (list = []));
      return list;
    };
    const inRanges = (ranges: readonly [number, number][], pos: number): boolean => ranges.some(([s, e]) => pos >= s && pos <= e);

    /**
     * True when an identifier ultimately resolves (alias hops + local const
     * chains, depth-capped) to a declaration inside a generated registry module
     * (recognized by the generator ownership header) — e.g. `ids` imported from
     * `registry.generated.ts`, or `const w = ids.weather`.
     */
    const rootIsGeneratedRegistry = (id: import('typescript').Identifier, depth = 0): boolean => {
      if (depth > 8) return false;
      let symbol = checker.getSymbolAtLocation(id);
      const seen = new Set<unknown>();
      for (let hop = 0; hop < 8 && symbol && !seen.has(symbol); hop++) {
        seen.add(symbol);
        for (const decl of symbol.declarations ?? []) {
          const file = decl.getSourceFile();
          if (ts.isVariableDeclaration(decl) && file.text.startsWith(GENERATOR_HEADER)) return true;
          if (ts.isVariableDeclaration(decl) && decl.initializer) {
            const init = unwrapped(ts, decl.initializer);
            if (ts.isIdentifier(init)) return rootIsGeneratedRegistry(init, depth + 1);
            if (ts.isPropertyAccessExpression(init) && !init.questionDotToken) {
              let root: import('typescript').Expression = init;
              while (ts.isPropertyAccessExpression(root) && !root.questionDotToken) root = root.expression;
              if (ts.isIdentifier(root)) return rootIsGeneratedRegistry(root as import('typescript').Identifier, depth + 1);
            }
            if (ts.isCallExpression(init)) {
              let callee: import('typescript').Expression = unwrapped(ts, init.expression);
              while (ts.isPropertyAccessExpression(callee) && !callee.questionDotToken) callee = callee.expression;
              if (ts.isIdentifier(callee)) return rootIsGeneratedRegistry(callee as import('typescript').Identifier, depth + 1);
            }
          }
        }
        if (symbol.flags & ts.SymbolFlags.Alias) {
          try {
            symbol = checker.getAliasedSymbol(symbol);
          } catch {
            return false;
          }
        } else break;
      }
      return false;
    };
    const locOf = (file: string, pos: number): string => {
      const source = sources.get(file);
      const rel = relative(root, file).split('\\').join('/');
      if (!source) return `${rel}:${pos}`;
      const lc = source.getLineAndCharacterOfPosition(pos);
      return `${rel}:${lc.line + 1}:${lc.character + 1}`;
    };

    const findReferences = (symbol: import('typescript').Symbol): { node: import('typescript').Node; file: string }[] => {
      const refs: { node: import('typescript').Node; file: string }[] = [];
      for (const source of program.getSourceFiles()) {
        const file = resolve(source.fileName);
        if (!fileSet.has(file) || source.isDeclarationFile) continue;
        const visit = (node: import('typescript').Node): void => {
          if (ts.isIdentifier(node) && checker.getSymbolAtLocation(node) === symbol) refs.push({ node, file });
          ts.forEachChild(node, visit);
        };
        visit(source);
      }
      return refs;
    };

    // Pass A: JSX stamps (testIdProps spreads, testIdValue bindings, raw attrs).
    for (const [file, source] of sources) {
      const visit = (node: import('typescript').Node): void => {
        if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
          for (const attr of node.attributes.properties) {
            if (ts.isJsxAttribute(attr)) {
              if (attr.name.getText(source) === attribute) {
                errors.push({ file, pos: attr.getStart(source), message: `RAW_ATTRIBUTE: raw ${attribute} attribute is not allowed in a strict build; use {...testIdProps(id)}` });
                continue;
              }
              const init = attr.initializer;
              if (init && ts.isJsxExpression(init) && init.expression) {
                const expr = unwrapped(ts, init.expression);
                if (ts.isCallExpression(expr) && resolveHelper(expr.expression) === 'testIdValue') {
                  if (expr.arguments.length !== 1) {
                    errors.push({ file, pos: attr.getStart(source), message: 'UNSAFE_STAMP: testIdValue takes exactly one argument' });
                    continue;
                  }
                  consumed(file).push([expr.arguments[0].getStart(source), expr.arguments[0].getEnd()]);
                  edits(file).push({ start: attr.getStart(source), end: attr.getEnd() });
                }
              }
              continue;
            }
            if (!ts.isJsxSpreadAttribute(attr)) continue;
            const spread = unwrapped(ts, attr.expression);
            if (!ts.isCallExpression(spread) || resolveHelper(spread.expression) !== 'testIdProps') continue;
            const [idArg, attrArg, ...extra] = spread.arguments;
            if (extra.length || !idArg) {
              errors.push({ file, pos: attr.getStart(source), message: 'UNSAFE_STAMP: testIdProps takes one ID and an optional attribute name' });
              continue;
            }
            if (attrArg) {
              const lit = unwrapped(ts, attrArg);
              if (!ts.isStringLiteralLike(lit) || lit.text !== attribute) {
                errors.push({ file, pos: attr.getStart(source), message: `UNSAFE_STAMP: stamp attribute must be "${attribute}"` });
                continue;
              }
            }
            // The ID expression must be provably test-only.
            const checkPure = (expr: import('typescript').Expression): boolean => {
              const e = unwrapped(ts, expr);
              if (ts.isIdentifier(e) || ts.isStringLiteralLike(e) || ts.isNumericLiteral(e)) return true;
              if (ts.isPropertyAccessExpression(e) && !e.questionDotToken) return checkPure(e.expression);
              if (ts.isCallExpression(e) && !e.questionDotToken) {
                let callee = unwrapped(ts, e.expression);
                if (resolveHelper(callee) === 'defineTestId') return true;
                while (ts.isPropertyAccessExpression(callee) && !callee.questionDotToken) callee = unwrapped(ts, callee.expression);
                if (ts.isIdentifier(callee)) {
                  const sym = checker.getSymbolAtLocation(callee);
                  if (sym && removedSymbols.has(sym)) return true;
                  const decl = sym?.valueDeclaration ?? sym?.declarations?.[0];
                  if (decl && ts.isVariableDeclaration(decl) && decl.initializer) {
                    const init = unwrapped(ts, decl.initializer);
                    if (ts.isCallExpression(init) && resolveHelper(init.expression) === 'defineTestId') return true;
                  }
                  if (rootIsGeneratedRegistry(callee)) return true;
                }
                return false;
              }
              return false;
            };
            if (!checkPure(idArg)) {
              errors.push({ file, pos: attr.getStart(source), message: 'SIDE_EFFECT: the testIdProps argument contains a call that cannot be proven test-only; move it out or restructure' });
              continue;
            }
            consumed(file).push([idArg.getStart(source), idArg.getEnd()]);
            edits(file).push({ start: attr.getStart(source), end: attr.getEnd() });
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }

    // Pass B: defineTestId / defineTestIdScope declarations — remove only when
    // every program-wide reference is consumed by a stamp, an import/export
    // specifier of the same symbol, or another removed declaration.
    for (const [file, source] of sources) {
      const visit = (node: import('typescript').Node): void => {
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
          const init = unwrapped(ts, node.initializer);
          if (ts.isCallExpression(init) && !init.questionDotToken) {
            const helper = resolveHelper(init.expression);
            if (helper === 'defineTestId' || helper === 'defineTestIdScope') {
              const symbol = checker.getSymbolAtLocation(node.name);
              if (symbol) {
                let safe = true;
                for (const ref of findReferences(symbol)) {
                  const refSource = sources.get(ref.file);
                  if (!refSource) continue;
                  const pos = ref.node.getStart(refSource);
                  if (inRanges(consumedByFile.get(ref.file) ?? [], pos)) continue;
                  const parent = ref.node.parent;
                  if ((ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent)) && parent.name === ref.node) continue;
                  if (inRanges(removedDeclRangesByFile.get(ref.file) ?? [], pos)) continue;
                  if (ref.file === file && ref.node === node.name) continue;
                  errors.push({ file: ref.file, pos, message: `TESTID_IN_BUSINESS_CODE: "${ref.node.getText(refSource)}" is used outside a test ID stamp; keep the use and restructure, or drop it` });
                  safe = false;
                }
                if (safe) {
                  removedSymbols.add(symbol);
                  const statement = node.parent.parent;
                  if (ts.isVariableStatement(statement) && statement.declarationList.declarations.length === 1) {
                    removedRanges(file).push([statement.getStart(source), statement.getEnd()]);
                    consumed(file).push([statement.getStart(source), statement.getEnd()]);
                    edits(file).push({ start: statement.getStart(source), end: statement.getEnd() });
                  } else {
                    removedRanges(file).push([node.getStart(source), node.getEnd()]);
                    consumed(file).push([node.getStart(source), Math.min(node.getEnd() + 1, source.text.length)]);
                    edits(file).push({ start: node.getStart(source), end: Math.min(node.getEnd() + 1, source.text.length) });
                  }
                }
              }
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }

    // Pass C: drop import/export specifiers that are dead (aliased to a removed
    // declaration) or left without references, then empty clauses.
    for (const [file, source] of sources) {
      const visit = (node: import('typescript').Node): void => {
        const removeSpecifier = (spec: import('typescript').ImportSpecifier | import('typescript').ExportSpecifier): void => {
          const start = spec.getStart(source);
          edits(file).push({ start, end: Math.min(spec.getEnd() + 1, source.text.length) });
        };
        if (ts.isImportDeclaration(node) && node.importClause && !node.importClause.isTypeOnly) {
          const clause = node.importClause;
          const bindings = clause.namedBindings;
          if (bindings && ts.isNamedImports(bindings)) {
            const removed: import('typescript').ImportSpecifier[] = [];
            for (const spec of bindings.elements) {
              if (spec.isTypeOnly) continue;
              const sym = checker.getSymbolAtLocation(spec.name);
              if (!sym) continue;
              let aliased = sym;
              if (sym.flags & ts.SymbolFlags.Alias) {
                try {
                  aliased = checker.getAliasedSymbol(sym);
                } catch {
                  continue;
                }
              }
              if (removedSymbols.has(aliased)) {
                removed.push(spec);
                continue;
              }
              const refs = findReferences(sym);
              const live = refs.some((ref) => {
                const refSource = sources.get(ref.file);
                if (!refSource) return false;
                const pos = ref.node.getStart(refSource);
                if (inRanges(consumedByFile.get(ref.file) ?? [], pos)) return false;
                if (ref.node.parent === spec) return false;
                return true;
              });
              if (!live) removed.push(spec);
            }
            if (!clause.name && removed.length === bindings.elements.length) {
              // No default import and every named specifier is gone: remove the
              // whole statement so the module leaves the browser graph.
              edits(file).push({ start: node.getStart(source), end: node.getEnd() });
            } else {
              for (const spec of removed) removeSpecifier(spec);
            }
          }
        }
        if (ts.isExportDeclaration(node) && node.exportClause && ts.isNamedExports(node.exportClause) && !node.moduleSpecifier) {
          const removed: import('typescript').ExportSpecifier[] = [];
          for (const spec of node.exportClause.elements) {
            const sym = checker.getSymbolAtLocation(spec.name);
            if (!sym) continue;
            let aliased = sym;
            if (sym.flags & ts.SymbolFlags.Alias) {
              try {
                aliased = checker.getAliasedSymbol(sym);
              } catch {
                continue;
              }
            }
            if (removedSymbols.has(aliased)) removed.push(spec);
          }
          if (removed.length === node.exportClause.elements.length) {
            edits(file).push({ start: node.getStart(source), end: node.getEnd() });
          } else {
            for (const spec of removed) removeSpecifier(spec);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }

    // Apply edits per file; record errors.
    for (const [file, source] of sources) {
      const fileEdits = editsByFile.get(file) ?? [];
      let code: string | null = null;
      if (fileEdits.length) {
        const sorted = [...fileEdits].sort((a, b) => b.start - a.start);
        let out = source.text;
        for (const edit of sorted) out = out.slice(0, edit.start) + out.slice(edit.end);
        code = out;
      }
      results.set(file, { code, errors: errors.filter((e) => e.file === file) });
    }
    for (const error of errors) {
      const existing = results.get(error.file);
      if (existing) existing.errors.push(error);
      else results.set(error.file, { code: null, errors: [error] });
    }
    // Any file with errors fails the build as a whole.
    const allErrors = [...new Set(errors.map((e) => `${locOf(e.file, e.pos)} ${e.message}`))];
    if (allErrors.length) {
      const err = new Error(
        `[playwright-elements/testids] strict build failed:\n${allErrors.map((m) => `  ${m}`).join('\n')}`,
      );
      (err as { __testidsStrict?: boolean }).__testidsStrict = true;
      throw err;
    }
  };

  return {
    name: 'playwright-elements-testids',
    enforce: 'pre',
    apply(_config, env) {
      if (!strict) return false;
      const pe = process.env.PE_TESTIDS;
      if (pe === 'off') return true;
      if (pe === 'on') return false;
      return env.command === 'build';
    },
    configResolved(config) {
      root = config.root;
    },
    async buildStart() {
      await analyzeAll(root);
    },
    async transform(_code, id) {
      const file = resolve(id.split('?')[0]);
      if (!SOURCE_RE.test(file) || /\.d\.[cm]?ts$/.test(file)) return null;
      if (file.includes('node_modules')) return null;
      const result = results.get(file);
      if (!result || result.code === null) return null;
      return { code: result.code, map: null };
    },
    generateBundle(_options, bundle) {
      // Never leak removed source text or identifier names through source maps.
      for (const item of Object.values(bundle)) {
        const chunk = item as { map?: { sourcesContent?: (string | null)[]; names?: string[] } | null };
        if (chunk && chunk.map) {
          if (Array.isArray(chunk.map.sourcesContent)) chunk.map.sourcesContent = chunk.map.sourcesContent.map(() => null);
          if (Array.isArray(chunk.map.names)) chunk.map.names = [];
        }
      }
    },
    writeBundle(options, bundle) {
      // rolldown-vite may re-attach sourcesContent after generateBundle, so
      // sanitize the written .map files on disk as the reliable last step.
      const dir = options.dir ?? join(root, 'dist');
      for (const item of Object.values(bundle)) {
        const chunk = item as { fileName?: string; map?: unknown };
        if (!chunk.fileName || !chunk.map) continue;
        const mapFile = join(dir, chunk.fileName + '.map');
        if (!existsSync(mapFile)) continue;
        try {
          const map = JSON.parse(readFileSync(mapFile, 'utf8')) as {
            sourcesContent?: (string | null)[];
            names?: string[];
          };
          if (Array.isArray(map.sourcesContent)) map.sourcesContent = map.sourcesContent.map(() => null);
          if (Array.isArray(map.names)) map.names = [];
          writeFileSync(mapFile, JSON.stringify(map));
        } catch {
          // not a JSON map — leave it
        }
      }
    },
  };
};
