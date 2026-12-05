/**
 * Every rule of the purity prover, measured against `lib/`.
 *
 * The prover decides whether the expression inside a stamp may be deleted with
 * it: a wrong "yes" ships a page that lost an effect, a wrong "no" blocks a
 * build that is correct. These cases pin both directions - literals, reads,
 * plain data and pure builders vs. getters, writes, suspensions, constructors,
 * conditionals and any call the analysis cannot prove - plus the two registry
 * hooks the adapter plugs in.
 *
 * Importing the built module keeps this coverage on the artifact the bundler
 * loads instead of the source it was compiled from.
 */

import { test, expect } from '@playwright/test';
import { makeHelperResolver, unwrapped } from '../lib/cli/resolve';
import { makePurityProver, type PurityContext } from '../lib/vite/purity';
import { makeCanonical } from '../lib/vite/symbols';

const ts = require('typescript') as typeof import('typescript');

const PREAMBLE = [
  'declare function stamp(x: any): void;',
  'declare function compute(): string;',
  'declare function tag(parts: TemplateStringsArray, ...values: unknown[]): string;',
  'declare function sid(x: any): string;',
  'declare function factory(x: any): any;',
  'declare function bareFactory(x: any): any;',
  'declare function unsafeId(x: any): any;',
  'declare function ns(x: any): any;',
  'declare function defineTestId(a: any, b?: any): any;',
  'declare function testIdPathToValue(x: any): string;',
  "let bag: Record<number, string> = {};",
  'const plainArray = [1, 2];',
  "let label = 'a';",
  'let count = 0;',
  'interface Entry { id: string; title: string }',
  'declare const boardEntry: Entry;',
  'interface WatchRow { symbol: string }',
  'declare const watchRow: WatchRow;',
  'interface SparkPoint { openTime: number; close: number }',
  'declare const sparkPoint: SparkPoint;',
  'interface Article { url: string }',
  'declare const article: Article;',
].join('\n');

const programFor = (code: string): { program: import('typescript').Program; source: import('typescript').SourceFile } => {
  const fileName = '/virtual/probe.tsx';
  const source = ts.createSourceFile(fileName, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const options: import('typescript').CompilerOptions = {
    noLib: true,
    jsx: ts.JsxEmit.Preserve,
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
  };
  const host: import('typescript').CompilerHost = {
    getSourceFile: (name) => (name === fileName ? source : undefined),
    getDefaultLibFileName: () => '/virtual/lib.d.ts',
    writeFile: () => undefined,
    getCurrentDirectory: () => '/virtual',
    getCanonicalFileName: (name) => name,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n',
    fileExists: (name) => name === fileName,
    readFile: () => undefined,
  };
  return { program: ts.createProgram({ rootNames: [fileName], options, host }), source };
};

const HELPERS = [
  'sid',
  'factory',
  'bareFactory',
  'unsafeId',
  'ns',
  'defineTestId',
  'testIdPathToValue',
];

// The prover's job is to decide, given a resolver; the resolver is stubbed so a
// case exercises one rule instead of package resolution.
const stubResolver = (expression: import('typescript').Expression): string | undefined => {
  const node = unwrapped(ts, expression);
  return ts.isIdentifier(node) && HELPERS.includes(node.text) ? node.text : undefined;
};

const proveStampArgument = (
  body: string,
  hooks: Pick<PurityContext, 'isGeneratedRegistryRoot' | 'isRegistryChain'> = { isGeneratedRegistryRoot: () => false },
) => {
  const { program, source } = programFor(`${PREAMBLE}\n${body}`);
  const checker = program.getTypeChecker();
  const prover = makePurityProver({
    ts,
    checker,
    unwrapped: (expression) => unwrapped(ts, expression),
    resolveHelper: stubResolver,
    canonical: makeCanonical(ts, checker),
    ...hooks,
  });
  let target: import('typescript').Expression | undefined;
  const visit = (node: import('typescript').Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'stamp') {
      target = node.arguments[0];
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (!target) throw new Error('stamp(...) was not found in the probe source');
  return prover(target);
};

test.describe('what may be deleted with a stamp', () => {
  const allowed: Record<string, string> = {
    'string literal': "stamp('app-hero');",
    'numeric literal': 'stamp(42);',
    'a regular expression literal': 'stamp(/x/);',
    'a template without substitutions': 'stamp(`plain`);',
    'a read of a binding': 'const key = 1; stamp(key);',
    'a plain builder call': "stamp(sid('app-hero'));",
    'a declared factory call': "const row = defineTestId('items.row', {}); stamp(row('w1'));",
    'an inline factory chain': "stamp(defineTestId('items.row', {})( 'w1'));",
    'a plain builder of a plain builder': "stamp(factory('card')('k'));",
    'bareFactory over a literal': "stamp(bareFactory('card'));",
    'unsafeId over a literal': "stamp(unsafeId('card'));",
    'ns over a literal': "stamp(ns('card'));",
    'testIdPathToValue over a literal': "stamp(testIdPathToValue('card.shell'));",
    'string concatenation': "stamp('a' + 'b');",
    'an unsigned shift of a number': 'const n = 1; stamp(n >>> 1);',
    'a property of a const object literal': "const card = { id: 'w1' }; stamp(card.id);",
    'an element of a literal array': "const ids = ['w1']; stamp(ids[0]);",
    'an element read of a const array': 'stamp(plainArray[1]);',
    'a plain object literal': "stamp({ title: 'a', count: 1, flags: [true, null] });",
    'a template with a plain substitution': 'const w = 1; stamp(`app-${w}`);',
    // Info Board shapes: component props are interfaces, so the stamped fields
    // are PropertySignatures. A data field read is not an effect.
    'a field of an interface-typed value': 'stamp(boardEntry.id);',
    'a field read on a destructured prop': 'const { id } = boardEntry; stamp(id);',
    'a template with two field interpolations': 'stamp(`${watchRow.symbol}-${sparkPoint.openTime}`);',
    'a field of a serialized record': 'stamp(article.url);',
    // `in` over a plain object runs no user code: HasProperty on a plain object
    // invokes no getter and no trap.
    "'in' over a plain object literal": "const obj = { a: 1 }; stamp('a' in obj);",
    // A local class without Symbol.hasInstance and without a base class uses
    // OrdinaryHasInstance; a plain-data left operand has no trap in its chain.
    'instanceof a local class without a custom hasInstance': 'class Plain {} const o = { a: 1 }; stamp(o instanceof Plain);',
    // A computed member naming a different well-known symbol is not hasInstance.
    'instanceof a class with an unrelated computed symbol member': 'class Iter { [Symbol.iterator](): any { return null; } } const o = { a: 1 }; stamp(o instanceof Iter);',
    // An element access whose key is a const bound to a literal reads the same
    // member as the spelled-out form.
    'an element access with a const key': "const row = { id: 'w1' }; const key = 'id'; stamp(row[key]);",
    'an element access with a string literal key': "const row = { id: 'w1' }; stamp(row['id']);",
    'an element access with a numeric key on a plain object': "const row = { 0: 'w1' }; stamp(row[0]);",
    'a template with a boolean substitution': 'const b = true; stamp(`x-${b}`);',
    // A shorthand intermediate resolves to the value's own binding.
    'a field behind a shorthand intermediate': 'const row = { id: \'w1\' }; const holder = { row }; stamp(holder.row.id);',
    // A local class instance with plain fields reads as data; `readonly` changes nothing.
    'a readonly field of a local class instance': 'class Cfg { readonly key = \'w1\'; } const cfg = new Cfg(); stamp(cfg.key);',
    'a constructor that only assigns plain fields': 'class Cfg { key = \'w1\'; constructor() { this.key = \'w2\'; } } const cfg = new Cfg(); stamp(cfg.key);',
    'a constructor that returns this explicitly': 'class Cfg { readonly key = \'w1\'; constructor() { return this; } } const cfg = new Cfg(); stamp(cfg.key);',
    'a constructor handing this to a helper that only writes plain fields': 'class Cfg { key = \'w1\'; constructor() { touch(this); } } function touch(o: any) { o.key = \'w2\'; } const cfg = new Cfg(); stamp(cfg.key);',
    'instanceof a class with an unrelated post-declaration write': 'class C {} C.tag = 1 as never; const o = { a: 1 }; stamp(o instanceof C);',
  };

  for (const [name, body] of Object.entries(allowed)) {
    test(`accepts ${name}`, () => {
      expect(proveStampArgument(body)).toEqual({ ok: true });
    });
  }

  const rejected: [string, string, string][] = [
    ['an unknown call', 'stamp(compute());', 'calls code'],
    ['a getter read', 'const card = { get id() { return 1; } }; stamp(card.id);', 'getter'],
    ['an assignment', "stamp((label += 'b'));", 'assigns'],
    ['an increment', 'stamp((count++));', 'changes state'],
    ['a prefix increment', 'stamp(++count);', 'changes state'],
    ['a delete', 'const o: any = {}; stamp(delete o.x);', 'deletes'],
    ['a constructor', 'stamp(new Date());', 'constructs'],
    ['an optional read', 'const o: any = {}; stamp(o?.id);', 'optional read'],
    ['a nested unknown call in a builder', 'stamp(sid(compute()));', 'calls code'],
    ['a conditional', "stamp(count ? 'a' : 'b');", 'conditional'],
    // The relaxation above stops at real accessors and writes: these are the
    // cases it must still refuse, or deleting a stamp would run nothing.
    ['a class accessor', "class C { get id(): string { return 'x'; } } const c = new C(); stamp(c.id);", 'getter'],
    ['a write through a field', "stamp((boardEntry.id = 'x'));", 'assigns'],
    // The rest are the rules a consumer hits rarely, and the two shapes that
    // decide between "delete it" and "fail the build".
    ['a generator suspension', 'function* g(): any { stamp(yield); }', 'suspends the component'],
    ['an await', 'async function f(): Promise<any> { stamp(await compute()); }', 'suspends the component'],
    ['a tag function', 'stamp(tag`x`);', 'runs a tag function'],
    ['a spread inside a builder chain', "stamp(factory(...plainArray)('k'));", 'a spread argument'],
    ['an optional call', 'const f: any = {}; stamp(f?.());', 'optional call'],
    ['an index the analysis cannot read', 'stamp(bag[0]);', 'indexes a value that may run a getter'],
    ['a computed index', 'stamp(plainArray[compute() as unknown as number]);', 'computed index'],
    ['a shorthand object member', 'const v = 1; stamp({ v });', 'only plain property assignments'],
    ['a method in a literal', 'stamp({ run() { return 1; } });', 'only plain property assignments'],
    ['an array spread', 'stamp([...plainArray]);', 'a spread element cannot be proven'],
    ['a declared binding whose source is user code', "const row = compute(); stamp((row as any)('k'));", 'calls code'],
    ['a template with an unproven substitution', 'stamp(`${compute()}`);', 'calls code'],
    // Operator semantics: `in` and `instanceof` run traps/methods even though
    // they convert nothing.
    ['`in` on a value that may be a Proxy', "declare const maybe: object; stamp('a' in maybe);", 'Proxy'],
    ['`in` whose left operand may run toString', "declare const key: unknown; const obj = { a: 1 }; stamp(key in obj);", 'property key'],
    ['`instanceof` a class with a custom Symbol.hasInstance', 'class Gate { static [Symbol.hasInstance](v: unknown) { return true; } } stamp({} instanceof Gate);', 'Symbol.hasInstance'],
    ['`instanceof` with a left operand that may be a Proxy', 'declare const maybe: object; class Plain {} stamp(maybe instanceof Plain);', 'prototype chain'],
    ['`instanceof` a class whose base may hold hasInstance', 'class Base {} class Derived extends Base {} stamp({} instanceof Derived);', 'Symbol.hasInstance'],
    ['`instanceof` a non-local right operand', 'declare const C: any; stamp({} instanceof C);', 'Symbol.hasInstance'],
    // The current state of the object decides, not its initialiser: an accessor
    // or a valueOf installed after the literal (even through an alias) still runs.
    ['a getter installed through an alias', 'const row = { id: "w1" }; const alias = row; Object.defineProperty(alias, "id", { get() { return "w2"; } }); stamp(row.id);', 'getter'],
    ['an element access after the object was mutated', 'const row = { id: "w1" }; const key = "id"; Object.defineProperty(row, "id", { get() { return "w2"; } }); stamp(row[key]);', 'getter'],
    ['a valueOf installed after initialisation', 'const value = { n: 1 }; value.valueOf = () => 7; stamp(+value);', 'valueOf'],
    ['a toString installed after initialisation in a template', 'const o = { a: 1 }; o.toString = () => \'x\'; stamp(`${o}`);', 'toString'],
    ['a mutated object indexed by a const key', 'const row = { id: \'w1\' }; const key = \'id\'; row[key] = \'w2\'; stamp(row[key]);', 'getter'],
    ['`instanceof` a class with a static hasInstance property', 'class G { static [Symbol.hasInstance] = (v: unknown) => true; } stamp({} instanceof G);', 'Symbol.hasInstance'],
    ['`instanceof` a class with hasInstance spelled as an element access', 'class Gate { static [Symbol["hasInstance"]](v: unknown) { return true; } } stamp({} instanceof Gate);', 'Symbol.hasInstance'],
    ['`instanceof` a class with an unresolvable computed member', 'declare const key2: symbol; class G { static [key2](v: unknown) { return true; } } stamp({} instanceof G);', 'Symbol.hasInstance'],
    // A Proxy runs its get trap on every read; the checker sees only the target
    // type, so the construction itself has to clear the read - it cannot.
    ['a read off a Proxy', 'const row = new Proxy({ id: "w1" }, { get(t, k) { return "w2"; } }); stamp(row.id);', 'getter'],
    ['an element read off a Proxy', 'const row = new Proxy({ id: "w1" }, {}); stamp(row["id"]);', 'may run a getter'],
    ['`in` on a Proxy reached through alias chains', 'const row = new Proxy({}, {}); const a = row; const b = a; stamp("id" in b);', 'Proxy'],
    // Writes through alias chains and through a local function's parameter reach
    // the stamped object; a single-hop scan misses both.
    ['a getter installed through a chain of aliases', 'const row = { id: "w1" }; const a = row; const b = a; Object.defineProperty(b, "id", { get() { return "w2"; } }); stamp(row.id);', 'getter'],
    ['a getter installed by a local function the object is passed to', 'const row = { id: "w1" }; function install(o: any) { Object.defineProperty(o, "id", { get() { return "w2"; } }); } install(row); stamp(row.id);', 'getter'],
    ['a getter installed by a local function through an alias', 'const row = { id: "w1" }; const alias = row; function install(o: any) { Object.defineProperty(o, "id", { get() { return "w2"; } }); } install(alias); stamp(row.id);', 'getter'],
    ['a relational operator on an object', 'declare const o: object; stamp(o < 1);', 'valueOf() or toString()'],
    // A shorthand intermediate must resolve to the value's binding, or the
    // accessor hiding behind it is invisible.
    ['a getter behind a shorthand intermediate', 'const row = { get id() { return \'w2\'; } }; const holder = { row }; stamp(holder.row.id);', 'getter'],
    // Proxy.revocable(...).proxy carries the same get trap as new Proxy(...).
    ['a read through Proxy.revocable', 'const r = Proxy.revocable({ id: \'w1\' }, { get(t, k) { return \'w2\'; } }); stamp(r.proxy.id);', 'getter'],
    // A write after the class declaration installs Symbol.hasInstance just as well.
    ['`instanceof` a class rewritten with defineProperty after its declaration', 'class C {} Object.defineProperty(C, Symbol.hasInstance, { value: (v: unknown) => true }); stamp({} instanceof C);', 'Symbol.hasInstance'],
    ['`instanceof` a class with hasInstance assigned after its declaration', 'class C {} C[Symbol.hasInstance] = ((v: unknown) => true) as never; stamp({} instanceof C);', 'Symbol.hasInstance'],
    // An unrelated post-declaration write on the class does not block instanceof.
    // A computed key in an object literal is evaluated while the literal is
    // built, so a write inside it leaves with the stamp.
    ['a computed key that writes inside an object literal', "stamp({ [label += ' x']: 0 });", 'computes a key'],
    ['string concatenation of an object', "declare const obj: object; stamp(obj + '');", 'converts'],
    ['a plain literal mutated after declaration used in concatenation', "const v = { n: 1 }; v.n = 2; stamp(v + '');", 'converts'],
    ['a getter read through a literal element access', "const row = { get id() { return 'x'; } }; stamp(row['id']);", 'may run a getter'],
    // A class constructor decides what `new` returns and what reads run: a
    // `return new Proxy(this, …)` swaps the instance, and defineProperty on
    // `this` installs an accessor — both leave the class body reading as a
    // plain readonly field.
    ['a read off an instance whose constructor returns a Proxy', 'class Row { readonly id = \'w1\'; constructor() { return new Proxy(this, { get(t, k) { return \'w2\'; } }) as Row; } } const row = new Row(); stamp(row.id);', 'getter'],
    ['a getter installed by the constructor via defineProperty on this', 'class Row { readonly id = \'w1\'; constructor() { Object.defineProperty(this, \'id\', { get() { return \'w2\'; } }); } } const row = new Row(); stamp(row.id);', 'getter'],
    ['a getter installed by the constructor via defineProperty on an alias of this', 'class Row { readonly id = \'w1\'; constructor() { const instance = this; Object.defineProperty(instance, \'id\', { get() { return \'w2\'; } }); } } const row = new Row(); stamp(row.id);', 'getter'],
    ['a getter installed by the constructor through a local helper passed this', 'class Row { readonly id = \'w1\'; constructor() { install(this); } } function install(o: any) { Object.defineProperty(o, \'id\', { get() { return \'w2\'; } }); } const row = new Row(); stamp(row.id);', 'getter'],
    ['a getter installed by the constructor through a helper that aliases its parameter', 'class Row { readonly id = \'w1\'; constructor() { install(this); } } function install(o: any) { const inner = o; Object.defineProperty(inner, \'id\', { get() { return \'w2\'; } }); } const row = new Row(); stamp(row.id);', 'getter'],
    // Proxy statics spelled as an element access: Proxy['revocable'] is the
    // same call as Proxy.revocable and returns a proxy too.
    ['a read through Proxy[\'revocable\'] element access', "const p = Proxy['revocable']({ id: 'w1' }, { get(t, k) { return 'w2'; } }).proxy; stamp(p.id);", 'getter'],
    // A mutator through a shorthand holder member writes into the target object.
    ['a getter installed through a shorthand holder member', 'const row = { id: \'w1\' }; const holder = { row }; Object.defineProperty(holder.row, \'id\', { get() { return \'w2\'; } }); stamp(row.id);', 'getter'],
  ];

  for (const [name, body, reason] of rejected) {
    test(`rejects ${name} with coordinates`, () => {
      const verdict = proveStampArgument(body);
      expect(verdict.ok).toBe(false);
      if (verdict.ok) return;
      expect(verdict.reason).toContain(reason);
      // The diagnostic names the offending sub-expression, not the whole stamp.
      const reported = verdict.node.getText();
      expect(reported.length).toBeGreaterThan(0);
      expect(body).toContain(reported);
      expect(reported).not.toBe(body);
    });
  }

  test('rejects an expression nested deeper than the proof walks', () => {
    // Right-nested concatenation: each level costs one step of the depth budget.
    const nested = Array.from({ length: 14 }).reduce<string>((inner) => `('a' + ${inner})`, "'b'");
    const verdict = proveStampArgument(`stamp(${nested});`);
    expect(verdict.ok).toBe(false);
    if (verdict.ok) return;
    expect(verdict.reason).toContain('nested too deeply');
  });
});

test.describe('the registry hooks the adapter plugs in', () => {
  test('a chain rooted at a hand-written registry is deletable', () => {
    const verdict = proveStampArgument("stamp(ids.hero('w1'));", {
      isGeneratedRegistryRoot: () => false,
      isRegistryChain: () => true,
    });
    expect(verdict).toEqual({ ok: true });
  });

  test('a projection of a generated registry is deletable', () => {
    const verdict = proveStampArgument("stamp(ids.hero('w1'));", { isGeneratedRegistryRoot: () => true });
    expect(verdict).toEqual({ ok: true });
  });

  test('without a hook the same call is refused', () => {
    const verdict = proveStampArgument("stamp(ids.hero('w1'));", { isGeneratedRegistryRoot: () => false });
    expect(verdict.ok).toBe(false);
  });
});

test.describe('helper resolution', () => {
  test('recognises a shadowed local helper as not a package helper', () => {
    const { program, source } = programFor('function testIdProps(x: any) { return x; }\nconst value = testIdProps(1);\n');
    const checker = program.getTypeChecker();
    const resolve = makeHelperResolver(ts, checker);
    let found: import('typescript').Expression | undefined;
    const visit = (node: import('typescript').Node): void => {
      if (ts.isCallExpression(node)) found = node.expression;
      ts.forEachChild(node, visit);
    };
    visit(source);
    const callee = found;
    if (!callee) throw new Error('the probe source has no call expression');
    // A local function with the same name is not the package helper.
    expect(resolve(callee)).toBeUndefined();
  });
});
