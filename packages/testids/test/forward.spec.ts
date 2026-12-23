/**
 * Forwarding components: a stamp on a component the project declares as
 * passing it on is accepted, and only that component - matched by the symbol
 * the checker resolves, never by its spelling.
 */

import { test, expect } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import ts from 'typescript';
import { parseForwardEntries, resolveForwardEntries, unresolvedForwardDiagnostics, type ForwardResolution } from '../lib/cli/forward';
import { analyzeStamps } from '../lib/cli/stamps';

const LINK = `export const Link = (props: Record<string, unknown>) => <a {...omitTestIdAttribute(props)} />;
import { omitTestIdAttribute } from '@playwright-elements/testids/strippable';
`;

const dirs: string[] = [];

test.afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const write = (dir: string, files: Record<string, string>): void => {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
};

const programOf = (dir: string, files: Record<string, string>, options: ts.CompilerOptions = {}): ts.Program =>
  ts.createProgram(
    Object.keys(files).map((name) => join(dir, name)),
    {
      jsx: ts.JsxEmit.ReactJSX,
      strict: true,
      skipLibCheck: true,
      noEmit: true,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      ...options,
    },
  );

/** Analyzes `App.tsx` of a throwaway project with the given forward entries. */
const project = (files: Record<string, string>, forward: string[], options: ts.CompilerOptions = {}) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pe-forward-')));
  dirs.push(dir);
  write(dir, files);
  const program = programOf(dir, files, options);
  const { entries } = parseForwardEntries(forward);
  const resolution = resolveForwardEntries(ts, program, dir, entries);
  const app = join(dir, 'App.tsx');
  const result = analyzeStamps(ts, program.getSourceFile(app)!, program.getTypeChecker(), app, 'data-testid', resolution.matches);
  return {
    codes: result.diagnostics.map((diagnostic) => diagnostic.code),
    paths: result.stamps.map((stamp) => stamp.path),
    unresolved: unresolvedForwardDiagnostics(entries, [resolution], dir),
    outcomes: resolution.outcomes,
  };
};

test.describe('a forward entry is "<module>#<export>"', () => {
  test('the module is everything before the last "#", the export after it', () => {
    expect(parseForwardEntries(['next/link#default', '#internal/ui#Link', './src/ui/IconButton#IconButton'])).toEqual({
      entries: [
        { spelled: 'next/link#default', module: 'next/link', name: 'default' },
        { spelled: '#internal/ui#Link', module: '#internal/ui', name: 'Link' },
        { spelled: './src/ui/IconButton#IconButton', module: './src/ui/IconButton', name: 'IconButton' },
      ],
      errors: [],
    });
  });

  test('an entry with no module, no export or an export that is no identifier is refused by name', () => {
    const spelled = ['next/link', '#Link', 'next/link#', 'next/link#icon-button'];
    const { entries, errors } = parseForwardEntries(spelled);
    expect(entries).toEqual([]);
    expect(errors).toEqual(spelled.map((entry) => expect.stringContaining(JSON.stringify(entry))));
  });
});

test.describe('a stamp on a declared forwarding component', () => {
  const app = `import { Link } from './Link';\nexport const A = () => <Link {...testIdProps('nav.home')} />;`;

  test('is accepted and declares its path; undeclared, the same stamp is MACRO_NON_DOM', () => {
    const declared = project({ 'Link.tsx': LINK, 'App.tsx': app }, ['./Link#Link']);
    expect(declared.codes).toEqual([]);
    expect(declared.paths).toEqual(['nav.home']);
    expect(project({ 'Link.tsx': LINK, 'App.tsx': app }, []).codes).toEqual(['MACRO_NON_DOM']);
  });

  test('matches a default import, an alias, a namespace member and a barrel re-export', () => {
    const defaultLink = `export default function Link(props: Record<string, unknown>) { return <a {...props} />; }`;
    expect(
      project({ 'Link.tsx': defaultLink, 'App.tsx': `import Anchor from './Link';\nexport const A = () => <Anchor {...testIdProps('nav.home')} />;` }, ['./Link#default']).codes,
    ).toEqual([]);
    expect(
      project({ 'Link.tsx': LINK, 'App.tsx': `import { Link as Anchor } from './Link';\nexport const A = () => <Anchor {...testIdProps('nav.home')} />;` }, ['./Link#Link']).codes,
    ).toEqual([]);
    const barrel = { 'Link.tsx': LINK, 'ui.ts': `export { Link } from './Link';\n` };
    for (const entry of ['./Link#Link', './ui#Link']) {
      expect(project({ ...barrel, 'App.tsx': `import * as ui from './ui';\nexport const A = () => <ui.Link {...testIdProps('nav.home')} />;` }, [entry]).codes, entry).toEqual([]);
      expect(project({ ...barrel, 'App.tsx': `import { Link } from './ui';\nexport const A = () => <Link {...testIdProps('nav.home')} />;` }, [entry]).codes, entry).toEqual([]);
    }
  });

  test('matches the default import of an `export =` module', () => {
    const files = {
      'legacy.d.ts': `declare const Legacy: (props: Record<string, unknown>) => null;\nexport = Legacy;\n`,
      'App.tsx': `import Legacy from './legacy';\nexport const A = () => <Legacy {...testIdProps('nav.legacy')} />;`,
    };
    expect(project(files, ['./legacy#default'], { esModuleInterop: true }).codes).toEqual([]);
  });

  test('matches a forwarder typed as a union or an intersection by that type, and by any member of its union', () => {
    const forwarders = {
      intersection: `export const Link = Object.assign((props: Record<string, unknown>) => <a {...omitTestIdAttribute(props)} />, { displayName: 'Link' });`,
      // A function or a class, as React's ComponentType is: neither member reduces into the other.
      union: `type Props = Record<string, unknown>;\nexport const Link: ((props: Props) => any) | (new (props: Props) => object) = (props: Props) => <a {...omitTestIdAttribute(props)} />;`,
      // One member is a subtype of the other, so a union with another component can reduce it away.
      reducible: `type Props = Record<string, unknown>;\nexport const Link: ((props: Props) => any) | ((props: Props, context: unknown) => any) = (props: Props) => <a {...omitTestIdAttribute(props)} />;`,
    };
    const consumers = {
      letCopy: 'let Copy = Link;',
      optionalHolder: 'const ui: { Link?: typeof Link } = { Link };\nconst Copy = ui.Link!;',
      pickedWithAnother: 'declare const cond: boolean;\nconst Copy = cond ? Link : (props: { href: string }) => <i title={props.href} />;',
      arrayIndex: 'const Copy = [Link, (props: { href: string }) => <i title={props.href} />][0];',
    };
    const seen: Record<string, string[]> = {};
    for (const [name, link] of Object.entries(forwarders)) {
      for (const [form, copy] of Object.entries(consumers)) {
        seen[`${name} ${form}`] = project(
          {
            'Link.tsx': `import { omitTestIdAttribute } from '@playwright-elements/testids/strippable';\n${link}`,
            'App.tsx': `import { Link } from './Link';\n${copy}\nexport const A = (rest: { href: string }) => <Copy {...rest} />;`,
          },
          ['./Link#Link'],
        ).codes;
      }
    }
    expect(seen).toEqual(Object.fromEntries(Object.keys(seen).map((key) => [key, ['UNSAFE_SPREAD']])));
  });

  test('matches a copy of a generic forwarder made with type arguments', () => {
    const files = {
      'Link.tsx': `import { omitTestIdAttribute } from '@playwright-elements/testids/strippable';\nexport function Link<Route extends string>(props: Record<string, unknown> & { href?: Route }) { return <a {...omitTestIdAttribute(props)} />; }`,
      'App.tsx': `import { Link } from './Link';\nconst AboutLink = Link<'/about'>;\nexport const A = (rest: { href: '/about' }) => <AboutLink {...rest} />;`,
    };
    expect(project(files, ['./Link#Link']).codes).toEqual(['UNSAFE_SPREAD']);
  });

  test('matches by the type of the named entry itself when it copies another component under an annotation or a cast', () => {
    const files = {
      'Base.tsx': `import { omitTestIdAttribute } from '@playwright-elements/testids/strippable';\nexport const Base = (props: Record<string, unknown>) => <a {...omitTestIdAttribute(props)} />;`,
      'ui.ts': `import { Base } from './Base';\ntype Comp = (props: Record<string, unknown> & { href?: string }) => any;\nexport const Annotated: Comp = Base;\nexport const Cast = Base as Comp;`,
      'App.tsx': `import { Annotated, Cast } from './ui';\nlet A = Annotated;\nlet C = Cast;\nexport const X = (rest: { href: string }) => <A {...rest} />;\nexport const Y = (rest: { href: string }) => <C {...rest} />;`,
    };
    expect(project(files, ['./ui#Annotated', './ui#Cast']).codes).toEqual(['UNSAFE_SPREAD', 'UNSAFE_SPREAD']);
  });

  test('matches a const copy made with an angle-bracket cast, in a .ts module', () => {
    const files = {
      'Link.tsx': `import { omitTestIdAttribute } from '@playwright-elements/testids/strippable';\nexport const Link = (props: Record<string, unknown>) => <a {...omitTestIdAttribute(props)} />;`,
      'ui.ts': `import { Link } from './Link';\nexport const NavLink = <any>Link;`,
      'App.tsx': `import { NavLink } from './ui';\nexport const A = (rest: { href: string }) => <NavLink {...rest} />;`,
    };
    expect(project(files, ['./Link#Link']).codes).toEqual(['UNSAFE_SPREAD']);
  });

  test('matches a forwarder typed any by symbol only: another value typed any is another component', () => {
    const anyLink = `export const Link: any = (props: Record<string, unknown>) => <a {...omitTestIdAttribute(props)} />;\nimport { omitTestIdAttribute } from '@playwright-elements/testids/strippable';`;
    const app = (tag: string) => `import { Link } from './Link';\ndeclare const Other: any;\nexport const A = (rest: { href: string }) => <${tag} {...rest} />;`;
    expect(project({ 'Link.tsx': anyLink, 'App.tsx': app('Link') }, ['./Link#Link']).codes).toEqual(['UNSAFE_SPREAD']);
    expect(project({ 'Link.tsx': anyLink, 'App.tsx': app('Other') }, ['./Link#Link']).codes).toEqual([]);
  });

  test('does not match another component that is merely spelled the same', () => {
    const app = `const Link = (props: Record<string, unknown>) => null;\nexport const A = () => <Link {...testIdProps('nav.home')} />;`;
    expect(project({ 'Link.tsx': LINK, 'App.tsx': `import './Link';\n${app}` }, ['./Link#Link']).codes).toEqual(['MACRO_NON_DOM']);
  });

  test('matches every binding that holds the declared component or has its type; a wrapper, a call\'s result, a value typed any that no binding traces and another declaration of the same shape are other components', () => {
    const files = (copy: string, tag: string) => ({
      'Link.tsx': LINK,
      'ui.ts': `export { Link } from './Link';\n`,
      'App.tsx': `import { Link } from './Link';\nimport * as ui from './ui';\ninterface Components { Link: typeof Link }\n${copy}\nexport const A = (rest: { href: string }) => <${tag} {...rest} />;\nexport const B = () => <${tag} {...testIdProps('nav.home')} />;`,
    });
    const copies = {
      direct: ['const Copy = Link;', 'Copy'],
      chained: ['const First = Link;\nconst Copy = First;', 'Copy'],
      member: ['const Copy = ui.Link;', 'Copy'],
      asserted: ['const Copy = (Link as typeof Link);', 'Copy'],
      memberOfCopy: ['const parts = ui;\nconst Copy = parts.Link;', 'Copy'],
      destructured: ['const { Link: Copy } = ui;', 'Copy'],
      destructuredModule: ["declare const loaded: typeof import('./ui');\nconst { Link: Copy } = loaded;", 'Copy'],
      heldShorthand: ['const parts = { Link };', 'parts.Link'],
      heldAssigned: ['const parts = { nav: ui.Link };', 'parts.nav'],
      destructuredHolder: ['const parts = { nav: Link };\nconst { nav: Copy } = parts;', 'Copy'],
      let: ['let Copy = Link;', 'Copy'],
      letDestructured: ['let { Link: Copy } = ui;', 'Copy'],
      arrayElement: ['const [Copy] = [Link];', 'Copy'],
      typedHolder: ['const nav: { Link: typeof Link } = { Link };', 'nav.Link'],
      interfaceHolder: ['const nav: Components = { Link };', 'nav.Link'],
      assertedHolder: ['const nav = { Link } as Components;', 'nav.Link'],
      destructuredTypedHolder: ['const nav: Components = { Link };\nconst { Link: Copy } = nav;', 'Copy'],
      nested: ['const holder = { inner: { Link } };\nconst { inner: { Link: Copy } } = holder;', 'Copy'],
      computedKey: ["const { ['Link']: Copy } = ui;", 'Copy'],
      elementAccess: ["const Copy = ui['Link'];", 'Copy'],
      comma: ['declare const n: number;\nconst Copy = (n, Link);', 'Copy'],
      staticMember: ['class Nav { static Link = Link; }', 'Nav.Link'],
      typedAnyCopy: ['const Copy: any = Link;', 'Copy'],
      pickedWithAnother: ['declare const cond: boolean;\nconst Copy = cond ? Link : (props: { href: string }) => <i title={props.href} />;', 'Copy'],
    };
    const others = {
      wrapper: ['const Copy = (props: { href: string }) => <i title={props.href} />;', 'Copy'],
      callResult: ['declare function dynamic(load: () => Promise<unknown>): (props: { href: string }) => null;\nconst Copy = dynamic(() => import(\'./Link\'));', 'Copy'],
      typedAnyUntraced: ['const Copy: any = [Link][0];', 'Copy'],
      sameShape: ['function Copy(props: Record<string, unknown>) { return <a title={String(props.title)} />; }', 'Copy'],
    };
    const codes = (table: Record<string, string[]>) =>
      Object.fromEntries(Object.entries(table).map(([name, [copy, tag]]) => [name, project(files(copy, tag), ['./Link#Link']).codes]));
    // A forwarder's opaque spread is refused and its stamp accepted; another component's spread passes and its stamp is MACRO_NON_DOM.
    expect(codes(copies)).toEqual(Object.fromEntries(Object.keys(copies).map((name) => [name, ['UNSAFE_SPREAD']])));
    expect(codes(others)).toEqual(Object.fromEntries(Object.keys(others).map((name) => [name, ['MACRO_NON_DOM']])));
  });

  test('matches a default export of any expression that has the declared component\'s type', () => {
    const forms = {
      parenthesised: 'export default (Link);',
      asserted: 'export default Link as typeof Link;',
      satisfying: 'export default Link satisfies unknown;',
      exportAssigned: 'export = (Link);',
    };
    const seen = Object.fromEntries(
      Object.entries(forms).map(([name, statement]) => [
        name,
        project(
          {
            'Link.tsx': LINK,
            'def.ts': `import { Link } from './Link';\n${statement}\n`,
            'App.tsx': `import Copy from './def';\nexport const A = (rest: { href: string }) => <Copy {...rest} />;`,
          },
          ['./Link#Link'],
          { esModuleInterop: true },
        ).codes,
      ]),
    );
    expect(seen).toEqual(Object.fromEntries(Object.keys(forms).map((name) => [name, ['UNSAFE_SPREAD']])));
  });

  test('is judged like a DOM element for its other spreads, stamped or not: an opaque one must go through omitTestIdAttribute', () => {
    const files = (body: string) => ({
      'Link.tsx': LINK,
      'App.tsx': `import { Link } from './Link';\nimport { omitTestIdAttribute } from '@playwright-elements/testids/strippable';\n${body}`,
    });
    const codes = (body: string, forward = ['./Link#Link']) => project(files(`export const A = (rest: { href: string }) => ${body};`), forward).codes;
    expect(codes(`<Link {...rest} {...testIdProps('nav.home')} />`)).toEqual(['UNSAFE_SPREAD']);
    expect(codes(`<Link {...rest} />`)).toEqual(['UNSAFE_SPREAD']);
    expect(codes(`<Link {...omitTestIdAttribute?.(rest)} {...testIdProps('nav.home')} />`)).toEqual(['UNSAFE_SPREAD']);
    expect(codes(`<Link {...omitTestIdAttribute(rest, undefined, false)} {...testIdProps('nav.home')} />`)).toEqual(['UNSAFE_SPREAD']);
    expect(codes(`<Link {...omitTestIdAttribute(rest)} {...testIdProps('nav.home')} />`)).toEqual([]);
    expect(codes(`<Link {...{ href: rest.href }} {...testIdProps('nav.home')} />`)).toEqual([]);
    expect(codes(`<Link {...testIdProps('nav.home')} {...omitTestIdAttribute(rest)} />`)).toEqual(['MACRO_NOT_LAST']);
    // A component no entry names keeps ordinary prop forwarding: its own JSX is where the spread is judged.
    expect(codes(`<Link {...rest} />`, [])).toEqual([]);
  });

  test('keeps the key rules: a key must be a string', () => {
    const files = (key: string) => ({
      'Link.tsx': LINK,
      'App.tsx': `import { Link } from './Link';\nexport const A = ({ id }: { id: ${key} }) => <Link {...testIdProps('nav.item', id)} />;`,
    });
    const keyed = project(files('string'), ['./Link#Link']);
    expect(keyed.codes).toEqual([]);
    expect(keyed.paths).toEqual(['nav.item']);
    expect(project(files('number'), ['./Link#Link']).codes).toEqual(['MACRO_KEY_TYPE']);
  });

  test('resolves through a root spelled behind a symlink', () => {
    const real = realpathSync(mkdtempSync(join(tmpdir(), 'pe-forward-real-')));
    const link = `${real}-link`;
    dirs.push(real, link);
    symlinkSync(real, link, 'junction');
    const files = { 'Link.tsx': LINK, 'App.tsx': app };
    write(real, files);
    // The program spells every file through the link; the entry resolves from the real root.
    const program = programOf(link, files);
    const resolution = resolveForwardEntries(ts, program, real, parseForwardEntries(['./Link#Link']).entries);
    expect(resolution.outcomes.get('./Link#Link')).toBe('resolved');
    const file = join(link, 'App.tsx');
    expect(analyzeStamps(ts, program.getSourceFile(file)!, program.getTypeChecker(), file, 'data-testid', resolution.matches).diagnostics).toEqual([]);
  });

  test('matches a package with ESM and CommonJS types by either declaration under nodenext, and keeps the outcome an entry had without the ESM one', () => {
    const declaration = 'export declare const Link: (props: Record<string, unknown>) => null;\n';
    const stamp = (from: string) => `import { Link } from '${from}';\nexport const A = () => <Link {...testIdProps('nav.home')} />;`;
    const judged = (files: Record<string, string>, roots: string[], entry: string, options: ts.CompilerOptions = { module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext }): { outcome?: string; codes: string[] } => {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pe-forward-dual-')));
      dirs.push(dir);
      write(dir, {
        'node_modules/dual/package.json': JSON.stringify({ name: 'dual', exports: { '.': { import: { types: './index.d.mts' }, require: { types: './index.d.cts' } } } }),
        'node_modules/dual/index.d.mts': declaration,
        'node_modules/dual/index.d.cts': declaration,
        ...files,
      });
      const program = programOf(dir, Object.fromEntries(roots.map((root) => [root, files[root]])), options);
      const resolved = resolveForwardEntries(ts, program, dir, parseForwardEntries([entry]).entries);
      const codes = roots.flatMap((root) => {
        const file = join(dir, root);
        return analyzeStamps(ts, program.getSourceFile(file)!, program.getTypeChecker(), file, 'data-testid', resolved.matches).diagnostics.map((diagnostic) => diagnostic.code);
      });
      return { outcome: resolved.outcomes.get(entry), codes };
    };
    const accepted = { outcome: 'resolved', codes: [] };
    const esm = JSON.stringify({ type: 'module' });
    expect(judged({ 'package.json': esm, 'App.tsx': stamp('dual') }, ['App.tsx'], 'dual#Link')).toEqual(accepted);
    expect(judged({ 'package.json': JSON.stringify({ type: 'commonjs' }), 'App.tsx': stamp('dual') }, ['App.tsx'], 'dual#Link')).toEqual(accepted);
    // An app whose own package.json says otherwise than the root's, and modules of both kinds in one program.
    expect(judged({ 'package.json': esm, 'web/package.json': '{}', 'web/App.tsx': stamp('dual') }, ['web/App.tsx'], 'dual#Link')).toEqual(accepted);
    expect(judged({ 'package.json': esm, 'App.tsx': stamp('dual'), 'old/package.json': '{}', 'old/App.tsx': stamp('dual') }, ['App.tsx', 'old/App.tsx'], 'dual#Link')).toEqual(accepted);
    // An entry spelled without the extension an ESM import needs, as the docs spell them.
    expect(judged({ 'package.json': esm, 'ui/Link.tsx': LINK, 'App.tsx': stamp('./ui/Link.js') }, ['App.tsx'], './ui/Link#Link')).toEqual(accepted);
    // An ESM declaration without the export, in a program that imports the package for another name: as without it, not this program's.
    const asym = {
      'node_modules/asym/package.json': JSON.stringify({ name: 'asym', exports: { '.': { import: { types: './index.d.mts' }, require: { types: './index.d.cts' } } } }),
      'node_modules/asym/index.d.mts': 'export declare const Other: () => null;\n',
      'node_modules/asym/index.d.cts': `${declaration}export declare const Other: () => null;\n`,
    };
    expect(judged({ 'package.json': esm, ...asym, 'App.tsx': "import { Other } from 'asym';\nexport const A = () => <Other />;" }, ['App.tsx'], 'asym#Link')).toEqual({ outcome: 'not-in-program', codes: [] });
    // A package the project cannot import is unresolved, though an ESM resolution would reach it.
    const esmOnly = {
      'node_modules/eo/package.json': JSON.stringify({ name: 'eo', exports: { '.': { import: { types: './esm/index.d.ts' } } } }),
      'node_modules/eo/esm/index.d.ts': declaration,
    };
    expect(judged({ ...esmOnly, 'App.tsx': 'export const A = () => null;' }, ['App.tsx'], 'eo#Lnik', { module: ts.ModuleKind.CommonJS, moduleResolution: ts.ModuleResolutionKind.Node10 }).outcome).toBe('unresolved');
    expect(judged({ 'package.json': JSON.stringify({ type: 'commonjs' }), ...esmOnly, 'App.tsx': 'export const A = () => null;' }, ['App.tsx'], 'eo#Link').outcome).toBe('unresolved');
  });
});

test.describe('UNRESOLVED_FORWARD', () => {
  const app = `import { Link } from './Link';\nexport const A = () => <Link {...testIdProps('nav.home')} />;`;

  test('names an entry whose module cannot be resolved, and one whose export is missing', () => {
    const { unresolved } = project({ 'Link.tsx': LINK, 'App.tsx': app }, ['./Lnik#Link', './Link#Lnik']);
    expect(unresolved.map((diagnostic) => [diagnostic.code, diagnostic.location])).toEqual([
      ['UNRESOLVED_FORWARD', 'forward'],
      ['UNRESOLVED_FORWARD', 'forward'],
    ]);
    expect(unresolved[0].message).toContain('"./Lnik#Link" names the module "./Lnik", which cannot be resolved');
    expect(unresolved[1].message).toContain('"./Link#Lnik" names "Lnik", which the module "./Link" does not export');
  });

  test('is silent for a module the program never imports, which admits nothing', () => {
    const files = { 'Link.tsx': LINK, 'Other.tsx': LINK.replace('Link', 'Other'), 'App.tsx': app };
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pe-forward-')));
    dirs.push(dir);
    write(dir, files);
    // Other.tsx exists on disk but is not a root name and nothing imports it.
    const program = programOf(dir, { 'Link.tsx': LINK, 'App.tsx': app });
    const { entries } = parseForwardEntries(['./Other#Other']);
    const resolution = resolveForwardEntries(ts, program, dir, entries);
    expect(resolution.outcomes.get('./Other#Other')).toBe('not-in-program');
    expect(unresolvedForwardDiagnostics(entries, [resolution], dir)).toEqual([]);
  });

  test('is judged over every program: unresolved in one subproject and resolved in another is fine', () => {
    const { entries } = parseForwardEntries(['./Link#Link']);
    const outcome = (value: string): ForwardResolution => ({ matches: () => false, outcomes: new Map([['./Link#Link', value as never]]) });
    expect(unresolvedForwardDiagnostics(entries, [outcome('unresolved'), outcome('resolved')], '/root')).toEqual([]);
    expect(unresolvedForwardDiagnostics(entries, [outcome('unresolved'), outcome('unresolved')], '/root').map((d) => d.code)).toEqual([
      'UNRESOLVED_FORWARD',
    ]);
    expect(unresolvedForwardDiagnostics(entries, [outcome('resolved'), outcome('no-export')], '/root').map((d) => d.code)).toEqual([
      'UNRESOLVED_FORWARD',
    ]);
  });
});

test.describe('in a module no tsconfig includes, while the build names forwarders', () => {
  /** Analyzes the module as an adapter does when no program read it: parsed, with no checker. */
  const outside = (body: string, forward?: 'unread') => {
    const file = '/virtual/outside/Outside.tsx';
    const sourceFile = ts.createSourceFile(file, body, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    return analyzeStamps(ts, sourceFile, undefined, file, 'data-testid', forward).diagnostics;
  };
  const codes = (body: string, forward?: 'unread'): string[] => outside(body, forward).map((diagnostic) => diagnostic.code);
  const spreadOn = (imports: string, tag: string): string => `${imports}\nexport const A = (rest: { href?: string }) => <${tag} {...rest} />;\n`;

  test('an opaque spread on a tag the module does not declare in scope as a function or class, or refers to other than as a tag, is refused, however the name is bound or used', () => {
    const refused = {
      default: spreadOn("import Link from 'next/link';", 'Link'),
      named: spreadOn("import { type Props, NavLink } from '../src/ui';", 'NavLink'),
      renamed: spreadOn("import { Link as L } from '../src/ui';", 'L'),
      namespace: spreadOn("import * as UI from '../src/ui';", 'UI.Link'),
      lowercaseNamespace: spreadOn("import * as ui from '../src/ui';", 'ui.nav.Link'),
      importEquals: spreadOn("import L = require('../src/ui');", 'L'),
      typeOnly: spreadOn("import type { Link } from '../src/ui';", 'Link'),
      required: spreadOn("const Link = require('next/link').default;", 'Link'),
      requiredInFunction: "export function A(rest: object) {\n  const Inner = require('../src/ui').NavLink;\n  return <Inner {...rest} />;\n}\n",
      constCopy: spreadOn("import Link from 'next/link';\nconst Copy = Link;", 'Copy'),
      letCopy: spreadOn("import Link from 'next/link';\nlet Copy = Link;", 'Copy'),
      destructured: spreadOn("import * as ui from '../src/ui';\nconst { Link: Copy } = ui;", 'Copy'),
      dynamicImport: spreadOn("const { default: Copy } = await import('next/link');", 'Copy'),
      callResult: spreadOn("declare function load(): any;\nconst Copy = load().Link;", 'Copy'),
      parameter: 'export const A = (Comp: any, rest: object) => <Comp {...rest} />;\n',
      memberOfLocal: spreadOn('function Local() { return null; }', 'Local.Link'),
      unbound: spreadOn('', 'Link'),
      letFunction: spreadOn('let Local = (props: object) => <i />;', 'Local'),
      reassigned: spreadOn("function Local(props: object) { return <i />; }\nLocal = require('next/link').default;", 'Local'),
      shadowed: "function Local(props: object) { return <i />; }\nexport const A = (Local: any, rest: object) => <Local {...rest} />;\n",
      ambientFunction: spreadOn('declare function Local(props: object): any;', 'Local'),
      ambientClass: spreadOn('declare class Local { render(): any; }', 'Local'),
      arrayAssign: spreadOn("function Local(props: object) { return <i />; }\n[Local] = [require('next/link').default];", 'Local'),
      objectAssign: spreadOn("function Local(props: object) { return <i />; }\n({ default: Local } = require('next/link'));", 'Local'),
      shorthandAssign: spreadOn("function Local(props: object) { return <i />; }\n({ Local } = require('../src/ui'));", 'Local'),
      parenthesisedAssign: spreadOn("function Local(props: object) { return <i />; }\n(Local) = require('next/link').default;", 'Local'),
      assertedAssign: spreadOn("function Local(props: object) { return <i />; }\n(Local as any) = require('next/link').default;", 'Local'),
      nonNullAssign: spreadOn("function Local(props: object) { return <i />; }\nLocal! = require('next/link').default;", 'Local'),
      forOf: spreadOn("function Local(props: object) { return <i />; }\nfor (Local of [require('next/link').default]) {}", 'Local'),
      forIn: spreadOn('function Local(props: object) { return <i />; }\nfor (Local in {}) {}', 'Local'),
      declareGlobal: spreadOn('declare global {\n  function Local(props: object): any;\n}', 'Local'),
      declareNamespace: spreadOn('declare namespace Kit {\n  function Local(props: object): any;\n}', 'Local'),
      nestedFunction: spreadOn('export function wrap() {\n  function Local(props: object) { return <i />; }\n  return Local;\n}', 'Local'),
      block: spreadOn('{\n  function Local(props: object) { return <i />; }\n}', 'Local'),
      decoratedExpression: spreadOn('declare function swap(target: any): any;\nconst Local = @swap class { render() { return null; } };', 'Local'),
      decorated: spreadOn('declare function swap(target: any): any;\n@swap class Local { render() { return null; } }', 'Local'),
      exportedFunction: spreadOn('export function Local(props: object) { return <i />; }', 'Local'),
      exportedConst: spreadOn('export const Local = (props: object) => <i />;', 'Local'),
      exportedLater: spreadOn('function Local(props: object) { return <i />; }\nexport { Local };', 'Local'),
      exportedRenamed: spreadOn('function Local(props: object) { return <i />; }\nexport { Local as Link };', 'Local'),
      exportedDefault: spreadOn('export default function Local(props: object) { return <i />; }', 'Local'),
      exportedDefaultName: spreadOn('function Local(props: object) { return <i />; }\nexport default Local;', 'Local'),
      exportedCopy: spreadOn('function Local(props: object) { return <i />; }\nexport const NavLink = Local;', 'Local'),
      exportedThroughCopy: spreadOn('function Local(props: object) { return <i />; }\nconst NavLink = Local;\nexport { NavLink };', 'Local'),
      exportedWrapped: spreadOn('declare function observer<T>(component: T): T;\nfunction Local(props: object) { return <i />; }\nexport default observer(Local);', 'Local'),
      exportedHolder: spreadOn('function Local(props: object) { return <i />; }\nexport const ui = { Local };', 'Local'),
      spreadAssign: spreadOn("function Local(props: object) { return <i />; }\n({ ...Local } = require('next/link').default);", 'Local'),
      inExtendsClause: spreadOn('function Local(props: object) { return <i />; }\nexport let NavLink: typeof Local;\nexport class Holder extends ((NavLink = Local), Object) {}', 'Local'),
      instantiationExport: spreadOn('function Local<T>(props: object) { return <i />; }\nexport const NavLink = Local<object>;', 'Local'),
      displayName: spreadOn("function Local(props: object) { return <i />; }\nLocal.displayName = 'Local';", 'Local'),
      awaitUsing: spreadOn('await using Local = (props: object) => <i />;', 'Local'),
      importedBesideNested: spreadOn("import Local from 'next/link';\nexport function wrap() {\n  function Local(props: object) { return <i />; }\n  return Local;\n}", 'Local'),
    };
    expect(Object.fromEntries(Object.entries(refused).map(([name, body]) => [name, codes(body, 'unread')]))).toEqual(
      Object.fromEntries(Object.keys(refused).map((name) => [name, ['UNSAFE_SPREAD']])),
    );
  });

  test('the refusal says why a component is judged, and offers what works where no program reads the module', () => {
    const [refusal] = outside(spreadOn("import Link from 'next/link';", 'Link'), 'unread');
    expect(refusal.location).toBe('/virtual/outside/Outside.tsx:2:57');
    expect(refusal.message).toMatch(
      /^Link is not a component this module declares and names only as a JSX tag or in a type, and the module is outside every tsconfig the build analyzed, so whether it is a component named in `forward` cannot be resolved: its spreads are judged as spreads on the element such a component renders, where a production build would ship a caller's "data-testid"\. /,
    );
    expect(refusal.message).toContain('Enumerate the props the element needs ({...{ id: props.id }}), or add "Outside.tsx" to the "include" of a tsconfig');
  });

  test('a component the module declares in scope as a function or class and refers to only as a tag (or in a type), and a spread it can read, are judged as in an analysed module', () => {
    const judged = {
      functionDeclaration: spreadOn('function Local(props: object) { return <i />; }', 'Local'),
      classDeclaration: spreadOn('class Local { render() { return null; } }', 'Local'),
      constArrow: spreadOn('const Local = (props: object) => <i />;', 'Local'),
      parenthesised: spreadOn('const Local = ((props: object) => <i />);', 'Local'),
      constFunction: spreadOn('const Local = function (props: object) { return <i />; };', 'Local'),
      constClass: spreadOn('const Local = class { render() { return null; } };', 'Local'),
      recursive: 'function Local(props: { depth: number }): any { return props.depth ? <Local depth={props.depth - 1} /> : <i />; }\nexport const A = (rest: { depth: number }) => <Local {...rest} />;\n',
      sameNameNotAValue: spreadOn(
        'function Local(props: object) { return <i />; }\nexport const sizes = { Local: 1 };\nexport const size = sizes.Local;\nexport class Box { Local = 1; }\nexport function loop<Local>() { Local: for (;;) { break Local; } }\nexport const T = () => <i Local="x" />;',
        'Local',
      ),
      typeOnlyUse: spreadOn('function Local(props: object) { return <i />; }\nexport type LocalProps = Parameters<typeof Local>[0];', 'Local'),
      declaredInScope: 'export const A = (rest: object) => {\n  function Local(props: object) { return <i />; }\n  return <Local {...rest} />;\n};\n',
      mergedNamespace: spreadOn('function Local(props: object) { return <i />; }\nnamespace Local { export const size = 1; }', 'Local'),
      enumerated: "import Link from 'next/link';\nexport const A = (rest: { href?: string }) => <Link {...{ href: rest.href }} />;\n",
    };
    expect(Object.fromEntries(Object.entries(judged).map(([name, body]) => [name, codes(body, 'unread')]))).toEqual(
      Object.fromEntries(Object.keys(judged).map((name) => [name, []])),
    );
    // A key the analysis can read is refused on any element, as it always was.
    expect(codes("import Link from 'next/link';\nexport const A = () => <Link {...{ 'data-testid': 'x' }} />;\n", 'unread')).toEqual(['RAW_ATTRIBUTE']);
  });

  test('without forwarders the module is judged as 2.0.1 judged it, and no forwarder admits a stamp there', () => {
    const imported = spreadOn("import Link from 'next/link';", 'Link');
    expect(codes(imported)).toEqual([]);
    // A plain lowercase tag is judged the same either way.
    const host = spreadOn('', 'a');
    expect(codes(host)).toEqual(['UNSAFE_SPREAD']);
    expect(codes(host, 'unread')).toEqual(['UNSAFE_SPREAD']);
    // Lowercase is the host element even when the module imports the name, and is judged as one.
    const [importedHost] = outside(spreadOn("import a from '../src/ui';", 'a'), 'unread');
    expect(importedHost.code).toBe('UNSAFE_SPREAD');
    expect(importedHost.message).not.toContain('this module declares');
    // What cannot be resolved is no forwarder: a stamp on the imported tag is still MACRO_NON_DOM.
    expect(codes("import Link from 'next/link';\nexport const A = () => <Link {...testIdProps('nav.home')} />;\n", 'unread')).toEqual(['MACRO_NON_DOM']);
  });
});

test('a relative entry is resolved from the tsconfig directory by the CLI and by every adapter, whatever directory the bundler runs from', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pe-forward-')));
  dirs.push(dir);
  write(dir, {
    'tsconfig.json': JSON.stringify({ compilerOptions: { jsx: 'preserve', strict: true, types: [] }, include: ['src'] }),
    'src/globals.d.ts': 'declare function testIdProps(path: string, key?: string): Record<string, string>;\n',
    'src/ui/NavLink.tsx': 'export const NavLink = (props: { href?: string }) => <a href={props.href} />;\n',
    'src/App.tsx': "import { NavLink } from './ui/NavLink';\nexport const App = () => <NavLink {...testIdProps('nav.home')} />;\n",
  });
  const entry = './src/ui/NavLink#NavLink';
  const bundlerRoot = join(dir, 'src');
  const lib = (path: string) => require(join(__dirname, '..', 'lib', path));

  const cli = spawnSync(process.execPath, [join(__dirname, '..', 'lib', 'cli', 'generate-registry.js'), 'generate', '--forward', entry, '--out', join(dir, 'registry.ts')], {
    cwd: bundlerRoot,
    encoding: 'utf8',
  });
  expect(cli.status, cli.stdout + cli.stderr).toBe(0);
  expect(readFileSync(join(dir, 'registry.ts'), 'utf8')).toContain('home: stampId("nav.home"),');

  const { testIdsPlugin: esbuildPlugin } = lib('esbuild/index.js') as typeof import('../lib/esbuild/index');
  let start: (() => Promise<void> | void) | undefined;
  esbuildPlugin({ forward: [entry] }).setup({
    initialOptions: { absWorkingDir: bundlerRoot },
    onStart: (callback: () => Promise<void> | void) => (start = callback),
    onLoad: () => undefined,
    onResolve: () => undefined,
  } as never);
  await expect(Promise.resolve(start!())).resolves.toBeUndefined();

  const { testIdsPlugin: vitePlugin } = lib('vite/index.js') as typeof import('../lib/vite/index');
  const vite = vitePlugin({ forward: [entry] });
  const context = { error: (message: unknown): never => { throw new Error(String(message)); } } as unknown as ThisParameterType<typeof vite.buildStart>;
  vite.apply({ root: bundlerRoot, command: 'build' }, { command: 'build' });
  vite.configResolved({ root: bundlerRoot } as Parameters<typeof vite.configResolved>[0]);
  await expect(Promise.resolve(vite.buildStart.call(context))).resolves.toBeUndefined();

  const { withTestIds } = lib('next/index.js') as typeof import('../lib/next/index');
  await expect(withTestIds({}, { forward: [entry], root: bundlerRoot })('phase-production-build', {})).resolves.toBeDefined();
  delete process.env.PE_TESTIDS_NEXT_BUILD;
});

test('every adapter judges a module no tsconfig includes by its forward entries: refused while they name a forwarder, as 2.0.1 judged it without', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pe-forward-')));
  dirs.push(dir);
  write(dir, {
    'tsconfig.json': JSON.stringify({ compilerOptions: { jsx: 'preserve', strict: true, types: [] }, include: ['src'] }),
    'src/globals.d.ts': 'declare function testIdProps(path: string, key?: string): Record<string, string>;\n',
    'src/ui/NavLink.tsx': 'export const NavLink = (props: { href?: string }) => <a href={props.href} />;\n',
    'outside/Outside.tsx': "import { NavLink } from '../src/ui/NavLink';\nexport const Outside = (rest: { href?: string }) => <NavLink {...rest} />;\n",
  });
  const outside = join(dir, 'outside', 'Outside.tsx');
  const code = readFileSync(outside, 'utf8');
  const refusal = /outside[\\/]Outside\.tsx:2:\d+ \[UNSAFE_SPREAD\] NavLink is not a component this module declares and names only as a JSX tag or in a type/;
  const lib = (path: string) => require(join(__dirname, '..', 'lib', path));

  const { testIdsPlugin: esbuildPlugin } = lib('esbuild/index.js') as typeof import('../lib/esbuild/index');
  const esbuild = async (forward: string[]): Promise<unknown> => {
    let start: (() => Promise<void> | void) | undefined;
    let load: ((args: { path: string }) => unknown) | undefined;
    esbuildPlugin({ forward }).setup({
      initialOptions: { absWorkingDir: dir },
      onStart: (callback: () => Promise<void> | void) => (start = callback),
      onLoad: (_options: unknown, callback: (args: { path: string }) => unknown) => (load = callback),
      onResolve: () => undefined,
    } as never);
    await start!();
    return load!({ path: outside });
  };

  const { testIdsPlugin: vitePlugin } = lib('vite/index.js') as typeof import('../lib/vite/index');
  const vite = async (forward: string[]): Promise<unknown> => {
    const plugin = vitePlugin({ forward });
    const context = { error: (message: unknown): never => { throw new Error(String(message)); } } as unknown as ThisParameterType<typeof plugin.buildStart>;
    plugin.apply({ root: dir, command: 'build' }, { command: 'build' });
    plugin.configResolved({ root: dir } as Parameters<typeof plugin.configResolved>[0]);
    await plugin.buildStart.call(context);
    return plugin.transform.call(context, code, outside);
  };

  const { withTestIds } = lib('next/index.js') as typeof import('../lib/next/index');
  const loader = lib('next/loader.js') as typeof import('../lib/next/loader');
  const next = async (forward: string[]): Promise<unknown> => {
    const config = await withTestIds({}, { forward, root: dir })('phase-production-build', {});
    delete process.env.PE_TESTIDS_NEXT_BUILD;
    const options = (config.turbopack!.rules!['*.tsx'] as { loaders: { options: Record<string, unknown> }[] }[])[0].loaders[0].options;
    return new Promise((settle, fail) => {
      loader.call(
        { resourcePath: outside, getOptions: () => options as never, async: () => (error: Error | null, content?: string) => (error ? fail(error) : settle(content)) },
        code,
      );
    });
  };

  for (const [name, run] of [['esbuild', esbuild], ['vite', vite], ['next', next]] as const) {
    await expect(run(['./src/ui/NavLink#NavLink']), name).rejects.toThrow(refusal);
    expect(await run([]).then(() => 'built', (error: Error) => error.message), name).toBe('built');
  }
});
