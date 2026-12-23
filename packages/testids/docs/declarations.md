# Write a declaration

A **declaration** is the place in your source where a test ID is written once. There are three
forms, one per lane, and a project uses exactly one lane:

| Lane | You write | The build does |
|---|---|---|
| JSX, macro mode | `{...testIdProps('board.header')}` | removes the spread before JSX lowering |
| templates, runtime mode | `testIds.value(stampId('board.header'))` | nothing |
| no framework, runtime mode | `testIds.props(stampId('board.header'))` | nothing |

An **stamp** is the object a declaration produces (`stampId`, `stampProps`), and the **generated
module** is the file `generate-registry` writes so tests can import `ids` and `selectors`.

## Write the first one

```tsx
// src/components/BoardHeader.tsx
export function BoardHeader() {
  return <header {...testIdProps('board.header')}>Board</header>
}
```

A declaration is the ID inside the call, never the attribute: `data-testid="board.header"` is a
build error (`RAW_ATTRIBUTE`), because an attribute written by hand cannot be proven unique or
removed.

## Put it on an element

The stamp goes on the element that reaches the DOM: a lowercase tag, or a tag the type checker
types as tag names only (a type parameter counts by its constraint, `T extends 'h1' | 'h2'`).

```tsx
export function ResultsRow({ headingTag: Heading }: { headingTag: 'h1' | 'h2' }) {
  return <Heading {...testIdProps('results.heading')}>Results</Heading>
}
```

With the stamp on it, such a tag is judged as a DOM element for its other spreads too: an opaque
one is `UNSAFE_SPREAD` until it goes through `omitTestIdAttribute`. Without a stamp it is judged
as a component, as it was before 2.1.

On a component (`<Card>`, `<ui.Card>`), on a tag whose type also admits a component, or on one
typed as a plain `string`, the stamp is refused (`MACRO_NON_DOM`): move it to the element the
component renders.

The exception is a component that passes its props on to the one element it renders - a link, an
icon button. Name it in `forward` as `<module>#<export>`, in the build plugin and in
`generate-registry --forward`, and the stamp goes on the call site:

```tsx
// forward: ['next/link#default']
<Link href="/" {...testIdProps('nav.home')} />
```

The entry is resolved the way an import written beside the project's `tsconfig.json` is (a
`paths` alias works, and the entry needs no extension), wherever the bundler runs from, so the
plugin and the generator read the same entries. Under `node16` or `nodenext`, a package that gives
ESM and CommonJS modules a declaration each is matched by either. The component is matched by symbol, through imports, re-exports and a `const`
that copies it (behind a cast or type arguments too, `const About = Link<'/about'>`), and by type:
a tag whose type is, as TypeScript represents it, the type of the entry or of a `const` it copies
(for one typed as a union, any member of it), or a union that includes one of these. A `let`
copy, a destructuring (`const { Link: L } = ui`), a holder typed `typeof Link`, an element access,
a class member or a default export of an expression keeps that type. Matching by type is identity,
not assignability, so it cannot tell what a type means, only which type it is:
- a binding typed otherwise is another component, and its spreads are judged as any component's,
  as in 2.0.1: a wider type (`ElementType` or `ComponentType` when the forwarder's type is not one
  of their members, a polymorphic `as` prop typed so), another spelling of the same type (`FC<P>`
  and `FunctionComponent<P>` are two types here), a type parameter (`C extends typeof Link`), a
  type narrowed at the tag (`'displayName' in L ? <L {...rest} /> : null`), the narrower type of a
  type-argument copy when another binding holds it (`let L = About`), and `any` that no `const`
  copy traces back;
- a wrapper or higher-order component around it (`memo(Link)`, `next/dynamic`) and a class that
  extends it are other components too;
- a value of the very same type is matched as the component, whatever it holds: a forwarder typed
  with a shared alias (`FC<any>`) makes every value of that type one, and one typed
  `FunctionComponent<P>` makes a prop typed `ComponentType<P>` one.

An entry the project cannot resolve is
`UNRESOLVED_FORWARD`. The declaration is trusted: a component that drops its
props loses the ID in the E2E lane, and the test that looks for it fails.

The declaration also says where the component's props land, so every other spread on it is judged
as a spread on that DOM element, with or without a stamp. The element may be one the analysis never
reads (`next/link` renders its `<a>` from `node_modules`), and in a production build the stamp is
gone, so an opaque spread is the one thing left that could write the attribute:

```tsx
<Link href="/" {...rest} {...testIdProps('nav.home')} />                      // UNSAFE_SPREAD
<Link href="/" {...omitTestIdAttribute(rest)} {...testIdProps('nav.home')} />  // accepted
```

A module no tsconfig includes has no symbols to match, so it cannot tell a forwarder from
another component. There, while `forward` names a component, every component tag is judged as a
forwarder for its spreads, unless the module declares it as a function or a class (a function or
class declaration that is not exported, decorated or `declare`d, or a `const` whose value is a
function or undecorated class expression) in a scope around the tag, and refers to that name
nowhere else except as a JSX tag or in a type. Any other use of the name may hand the value on or
replace it (an export, a copy, `observer(Link)`, a class's `extends (…)`, type arguments on the
value, an assignment or loop target, `Link.displayName`, an import, a parameter), so a forward
entry may name it. The rule reads names only: a value handed on without its name (`this` in a
class, a function expression's own name, decorator metadata, the `type` of an element the tag
creates) is not seen, so a forwarder that such a module hands on that way is not recognized there. A member tag (`<ui.Link>`), a declaration
in another scope and a name the module never binds are judged so too. An opaque spread on such a tag is `UNSAFE_SPREAD`,
wrapped or not, since `omitTestIdAttribute` is recognized by symbol as well. Add the module to a
tsconfig and wrap the spread, or enumerate the props it passes. A stamp there is already
`MACRO_OUT_OF_PROJECT`.

## Declare one ID per repeat

A keyed declaration takes a second argument: a value that is different per instance.

```tsx
export function WatchlistRow({ rowId, symbol }: { rowId: string; symbol: string }) {
  return <li {...testIdProps('watchlist.row', rowId)}>{symbol}</li>
}
```

The key must be a `string`-typed local that is live at the declaration - a parameter or a `const`
declared above the element. A property read (`row.symbol`) or a number is refused
(`MACRO_KEY_FORM`, `MACRO_KEY_TYPE`); compute it into a `const` first:

```tsx
const rowId = String(row.symbol)
```

The value that reaches the DOM is `pe1.<path>@<len>:<key>`; the unkeyed form is
`pe1.<path>`. Both are what `parseStampValue` reads back.

## Follow the path grammar

A path is dot-separated lowercase ASCII:

```text
board.header
watchlist.row
checkout.address.billing   accepted
Board.Header               refused: uppercase
board..header              refused: empty segment
__proto__                  refused: reserved segment
board.header.title         refused: board.header is already a leaf
```

Four rules, all enforced at build time and by the generator:

1. Every segment starts with a lowercase ASCII letter and continues with ASCII letters and digits
   only: no `-`, no `_`, no empty segment.
2. `__proto__`, `constructor` and `prototype` are reserved and refused.
3. One path is either a leaf or a branch, never both: `board.header` and `board.header.title`
   cannot coexist.
4. One declaration site per path **in the whole project**, whichever lane writes it. Two files
   that declare `board.header` are `DUPLICATE_PATH`, not last-one-wins.

File names, line numbers and render order never affect the value: move the component and the ID
stays the same.

## See what the declaration becomes

```bash
npx generate-registry generate   # writes src/testIds/registry.generated.ts
```

```ts
import { ids, selectors } from '../testIds/registry.generated'

await page.locator(selectors.board.header).click()
const header: TestId<'board.header'> = ids.board.header
```

Keyed paths get a function instead of a value: `ids.watchlist.row(rowId)` and
`selectors.watchlist.row.exact(rowId)`; `selectors.watchlist.row.family()` matches every instance
of the path.

## Check it worked

Run the generator, then the gate:

```bash
npx generate-registry check   # exit 0 when the module matches the source
```

Open DevTools in dev and look at the element - a keyed row shows

```html
<li data-testid="pe1.watchlist.row@4:AAPL">AAPL</li>
```

A production build shows no `data-testid` at all, and no `pe1.` string in the chunks.
