# Детальний план розробки `@playwright-elements/testids` v1.1.0

- **Статус:** ЗАТВЕРДЖЕНО і ВИКОНАНО (етапи 0–4, коміти `60d1083`…`2deef15` на `version/testIds-1.1.0`). Publish у npm / push / PR — окреме доручення.
- **Ветка:** `version/testIds-1.1.0` (зміни готуються локально для рев'ю; publish у npm, push, PR — окреме доручення)
- **Вхідні матеріали:** `testids-next-version-agent-task.uk.md` (контракт версії), чернетка Info Board у `project/project/` (еталон поведінки й тестів), поточний код `packages/testids` (1.0.1) і root `playwright-elements` (1.20.0)

## 0. Рамки

**У обсязі v1.1.0:** `defineTestId` у публичному API; source-based CLI `generate-registry` (generate/check/migrate/discover) без JSON; `defineTestIdScope` у `/registry`; strict Vite adapter у `/vite`; пакування bin; тести; документація.
**Поза обсягом:** публікація в npm, push, PR; ESLint-правило як окремий npm-пакет; масовий JSX-codemod; інференс бізнес-семантики в `discover`; webpack/Babel адаптер (лише згадка в README як майбутній); зміна чинної поведінки `sid`/`factory`/`bareFactory`/`ns`/`unsafeId`/`testIdProps`/`testIdValue`/`TEST_IDS_ENABLED`/`createStrippableAttribute`.

## 1. Аналіз вихідного стану (факти, на які спирається план)

| Джерело | Факт |
| --- | --- |
| `packages/testids` @1.0.1 | zero-dep, CJS, `sideEffects:false`, exports `. /builder /selectors /strippable`; src: `index/builder/strippable/selectors`; purity-чек: `lib/builder` = рівно 2 модулі; список експортів builder зафіксований у `test/purity.spec.ts`; bin відсутній |
| root `playwright-elements` @1.20.0 | re-export через `src/testIds/*` і `src/testids.ts`; subpaths `./testids`, `./testIds/builder`, `./testIds/selectors`; bin `generate-index` (yargs optional); залежність `"@playwright-elements/testids": "^1.0.0"` |
| CI `tests_pipeline.yml` | Node 22/24/26 × ubuntu/macos/windows + Bun 1.4.4; `build` → `ci:check-all` (entry-points / subpath-purity / readme-fences) → `test:types` → `test:unit` → `test:unit --workspace @playwright-elements/testids` → `integration:test` |
| Чернетка `project/project` | `tooling/generate-registry.ts` (903 рядки, JSON-вхід): валідація, keyCodec v1, scopes, aliases, safe emit, exit 0/1/2/3; реєстр 186 записів (131 static, 55 factory, 64 kind≠path); 13 юніт-тестів; ESLint-правило; `CardContent`/`WeatherHero`/`weather.elements.ts` |
| Baseline-розрив | production DOM: атрибут відсутній; production JS-бандл все ще містить `weather-retry`, `weather-location-name`, `market-watchlist-row` — закриває Етап 3 |

## 2. Цільова архітектура

```
packages/testids/
├── package.json          + bin.generate-registry, + exports ./registry ./vite, optional peers typescript/vite, version 1.1.0
├── tsconfig.build.json   browser/registry src → lib/ (CJS, як зараз)
├── tsconfig.cli.json     NEW: src/cli/** → lib/cli/ (CJS; shebang зберігає tsc; chmod +x у build)
├── src/
│   ├── index.ts          + re-export defineTestId (browser-safe)
│   ├── builder.ts        + defineTestId, типи опцій, pathToValue (kebab) — усередині, щоб purity-граф не змінився
│   ├── strippable.ts     без змін
│   ├── selectors.ts      без змін
│   ├── registry.ts       NEW browser-safe: defineTestIdScope, типи scope
│   ├── cli/              NEW node-only: generate-registry.ts (bin) + analyze/validate/render/emit/migrate/discover
│   └── vite/             NEW node-only: index.ts — testIdsPlugin({ strip: 'strict' }) → exports "./vite"
└── test/                 + define-test-id.spec.ts, registry.spec.ts, cli*.spec.ts, vite-plugin.spec.ts, fixtures/
```

**Purity-інваріанти:** browser entries (`.`, `/builder`, `/selectors`, `/strippable`, `/registry`) не імпортують Node API/TypeScript/Vite/Playwright/lodash; `./vite` і bin — node-only; CLI bierze TypeScript через dynamic `import('typescript')` із діагностикою `TYPESCRIPT_MISSING`; bin — CJS без top-level await, shebang `#!/usr/bin/env node`, працює на Node ≥ 22 і Bun. Root package реекспортує нові helpers; `generate-index` і чинні subpaths не змінюються.

## 3. Етапи та залежності

```
Етап 0 (інфраструктура пакета, build bin, CI-guards)
   → Етап 1 (defineTestId + CLI generate/check, no-config)
       → Етап 2 (migrate, discover, scopes, keyCodec, aliases)
       → Етап 3 (strict Vite adapter /vite)
           → Етап 4 (npm pack + приймальна матриця + docs + звіт)
```

Етапи 2 і 3 стартують після стабілізації Етапу 1 (нормалізований запис і валідація — спільні); можуть вестися паралельно. Коміти — по етапах, локально на гілці.

## 4. Детальна декомпозиція (WBS)

### Етап 0. Інфраструктура пакета, bin, CI-guards

| # | Задача | Файли | Критерій |
| --- | --- | --- | --- |
| 0.1 | Версія 1.1.0, `bin`, нові `exports`, `files`, optional peers | `packages/testids/package.json` | `npm pack --dry-run` показує bin і нові entry points |
| 0.2 | Розділити build: browser → `lib/`, cli → `lib/cli/`; shebang + chmod у build-скрипті | `tsconfig.build.json`, `tsconfig.cli.json`, `package.json` scripts | `lib/cli/generate-registry.js` існує, executable, із shebang |
| 0.3 | Purity/entry-point guards під нові точки входу без послаблень | `packages/testids/package.json` (`ci:check-purity`), `test/purity.spec.ts`, root `test/ci/check-subpath-purity.sh`, `test/ci/check-entry-points.sh` | builder досі 2 модулі; нові browser entries не тягнуть cli/vite/typescript |
| 0.4 | Базовий скелет CLI: parse args, exit codes 0/1/2/3, `--format text|json`, help | `src/cli/*` | ручний smoke: без аргументів → help/generate, exit 2 на поганих аргументах |

### Етап 1. `defineTestId` + source-based `generate`/`check`

| # | Задача | Файли | Тести |
| --- | --- | --- | --- |
| 1.1 | Типи й runtime `defineTestId`: static default → `TestId<K>`; `type:'factory'` + опц. `prefix` → `IdFactory<K>`; `type:'bare'` → prefix `''`; опції `value/prefix/kind/kindMode/sharedKind/aliases/keySamples/keyCodec/note` з перевіркою допустимості per type | `src/builder.ts` | `test/define-test-id.spec.ts`: значення, `.prefix`, `bare(0)==='0'`, `1` vs `'1'`, бренд за замовчуванням = path |
| 1.2 | Типовий рівень: `kind` literal, `kindMode:'generic'` ↔ `kind` взаємовиключні, `kind:'string'` → `TestId<'string'>`, nominal mismatch (`TestId<'weather.hero'>` ≠ `TestId<'weather.retry'>`), plain string відхиляється, структурний бренд між копіями | `src/builder.ts` + root `test/types`, `tsconfig.types.json` | type tests з `@ts-expect-error` |
| 1.3 | Спільна kebab-нормалізація `pathToValue` (використовують і runtime, і CLI): `weather.locationName→weather-location-name`, `marketWatchlist.row→market-watchlist-row`; точні правила для акронімів/цифр/Unicode фіксуються тестами | `src/builder.ts` + контрактні тесты | кейси в `define-test-id.spec.ts` |
| 1.4 | CLI scan: default пошук `tsconfig` (walk-up) → `parsed.fileNames`; fallback scan `src/**/*.{ts,tsx}` без tsconfig; виключення generated/tests/`*.d.ts`/node_modules/build; `--project`, `--out` (default `src/testIds/registry.generated.ts`), `--attribute`, прапор вимкнення `selectors` | `src/cli/analyze.ts` | `test/cli.spec.ts` з tmp-fixtures |
| 1.5 | Аналіз декларацій через TS AST + checker: named/aliased/namespace imports і обмежені re-exports із `@playwright-elements/testids`, `/builder`, `playwright-elements/testids`; сайти: top-level const, const у тілі компонента, shared `*.testids.ts`, inline у JSX; один символ через re-export = одне оголошення; дубль шляху → діагностика з обома локаціями; shadowed локальна функція — не декларація; без виконання коду | `src/cli/analyze.ts` | fixtures: кожна форма імпорту, shadowing, дубль path |
| 1.6 | Граматика опцій: рядки, скінченні числа, масиви, літеральні об'єкти, дужки, `as const`/`satisfies`; невідомі поля/дублікати ключів/обчислення/spreads → діагностика з координатами | `src/cli/validate.ts` | негативні fixtures per rule |
| 1.7 | Валідація реєстру (перенос із прототипу): reserved сегменти, duplicate path, leaf/group, duplicate brand без `sharedKind`, duplicate static value, prefix collisions за `prefix+'-'` (factory–static incl. `weather-hero` vs `weather-hero-summary`, factory–factory, рівні префікси — дозвіл напрямлений, alias за точним шляхом + reason), aliases unknown/dup/extra, keySamples через реальні builders, keyCodec v1 (arity/типи/нескінченні/`-0` vs `0`/довжина UTF-16), scopes (missing/dup name/cycle/family не на factory); + `assertNoPrefixCollisions` на зібраному реєстрі | `src/cli/validate.ts` | `test/cli.spec.ts`: кожен код діагностики, `related` для конфліктів |
| 1.8 | Детермінований рендер: сортування без locale, UTF-8/LF/фінальний перенос, екранування TS/CSS, header власності, `ids`, `selectors` (exact/family), `selectorScopes`, `testIdAttribute`, `keys`; байтова стабільність незалежно від порядку декларацій | `src/cli/render.ts` | тести: два прогони → identical bytes; перестановка → identical bytes |
| 1.9 | Безпечний запис: output у межах кореня, не symlink/hardlink на вхід, ownership header, `wx` lock + pid, tmp у тій же директорії, atomic rename, mtime/вміст зберігаються якщо без змін, збій лишає попередній артефакт, `check` read-only (нічого не створює), `check` missing → exit 1 | `src/cli/emit.ts` | `test/cli-io.spec.ts`: symlink/hardlink/traversal, lock contention → exit 3, UNOWNED_OUTPUT, збій → старий файл цілий |
| 1.10 | CLI UX: команди generate/check, без підкоманди → generate або help; `npx generate-registry` no-config; `--format json`; stdout — дані, stderr — діагностика; exit 0/1/2/3; `TYPESCRIPT_MISSING` із командою встановлення | `src/cli/generate-registry.ts` | spawn-bы tests проти скомпільованого bin |

### Етап 2. `migrate`, `discover`, scopes, keyCodec, aliases

| # | Задача | Тести |
| --- | --- | --- |
| 2.1 | `migrate --from`: AST legacy `export const ids={...} as const` (noResolve, без виконання); `sid` багатоаргументний join; `factory` + `aliasPrefixes` → aliases із reason; `bareFactory`; локальні `ns<K>()`; `unsafeId(рядок)` → static + note; коментарі; generics (literal kind, `<string>`→generic, `'string'`→kind); `sharedKind` авто при повторі kind; syntax error → `MIGRATE_SYNTAX`; unsupported → `MIGRATE_UNSUPPORTED` + `incomplete:true`, exit 2, файл не змінюється | `test/cli-migrate.spec.ts`: 13 сценаріїв прототипу, self-sufficient legacy fixture (186-елементний еталон Info Board — якщо checkout є, звірка по всіх шляхах/брендах/значеннях/префіксах/CSS) |
| 2.2 | `discover`: звіт `registered/candidate/missing/unresolved`; справжні `testIdProps` (named/alias/namespace), `defineTestId` inline, legacy `ids.*` через локальні const (depth ≤ 8), літеральний `data-testid` і `sid(...)` → candidate; computed attr → unresolved; missing на interactive tags і компонентах (exempt App/StrictMode/*Provider/*Boundary/*Probe); shadowed helper ігнорується; `.map()`/React `key` не є ідентичністю | `test/cli-discover.spec.ts` |
| 2.3 | `defineTestIdScope` у `src/registry.ts` (browser-safe маркер + типи); CLI збирає scope-декларації | `test/registry.spec.ts` |
| 2.4 | Генерація `selectorScopes.name({parentKey?, targetKey?})` → `{parent, target}`; параметри лише коли потрібні; валідація циклів/дублікатів/missing/family-не-factory; приклад `selectorScopes.weatherHeroLocation({parentKey:'w1'})` | `test/cli.spec.ts` + runtime-перевірка згенерованого коду |
| 2.5 | keyCodec v1 єдиний для емісії та валідації: `keys.<path>(...tuple)` із tuple-сигнатурою; формат `v1`+`<s|n><len UTF-16>:<value>`; захист від роздільників/Unicode/порожніх сегментів; `-0`≠`0`; number≠string; зміна версії генератора не міняє серіалізацію | `test/cli.spec.ts` (генерація) + `define-test-id.spec.ts` (runtime) |
| 2.6 | aliases → `aliasPrefixes` у згенерованому коді + звірка з `assertNoPrefixCollisions` | `test/cli.spec.ts` |
| 2.7 | ESLint-приклад у README: розпізнавання `testIdProps(retryId(cardId))` від `defineTestId`; заборона raw attr/підміни/подвійних spread | документаційний тест (приклад компілюється/лінтиться у fixture) |
| 2.8 | Root package: re-export `defineTestId`/`defineTestIdScope` через `src/testIds/*`, `src/testids.ts`; subpath `playwright-elements/testIds/registry` | root `test/types`, `ci:check-entry-points` |

### Етап 3. Strict Vite adapter (`@playwright-elements/testids/vite`)

| # | Задача | Тести |
| --- | --- | --- |
| 3.1 | Entry `./vite`, `testIdsPlugin({ strip: 'strict' })`; zero-user-transform інтеграція `plugins: [testIdsPlugin({strip:'strict'}), react()]`; bundler-agnostic core, гарантія — матриця Vite+React+граматика | fixture-app у `test/fixtures/` |
| 3.2 | Статичний прапор: пріоритет `PE_TESTIDS` + build mode як в емітері (`on` у production E2E зберігає JSX; `off` вимикає); межа «гарантія лише для build» задокументована; без паралельного ручного прапора | build-матриця 3.7 |
| 3.3 | AST-трансформ до зниження JSX: справжні імпорти (named/alias/namespace/re-export); видалення `testIdProps` spread і `testIdValue` binding, коли еквівалентно відсутньому атрибуту; лише тестові вирази/декларації/імпорти; зберегти `onClick`/`key`/`ref`/ARIA/інші spread і порядок; schema атрибута доходить до адаптера (`data-pw` не випадає) | `test/vite-plugin.spec.ts` на fixture-app |
| 3.4 | Ефекти: видаляти лише доведено безпечне (рядковий літерал, перевірений параметр + фабрика); side-effect/довільний виклик → або довести видалення, або **fail strict build** із координатами + порадою; raw `data-testid`/custom attr поза шляхом → помилка; unrelated effects зберегти | негативні fixtures: raw attr, test ID у business code, side-effect вираз → build error із координатами |
| 3.5 | Контракт артефакту: production HTML/JS/CSS/lazy chunks без тестових атрибутів, значень, префіксів, ключів реєстру, scope metadata, вмісту згенерованого модуля; source maps не повертають вилучений текст через `sourcesContent` (санітизація або відхилення конфіга); доказ — унікальні контрольні ID + аналіз графа; задокументувати гарантовані deploy surfaces першого випуску | сканер артефактів у `test/vite-plugin.spec.ts` |
| 3.6 | DOM-перевірки Playwright/Chromium: production `getAttribute('data-testid')===null`; E2E `PE_TESTIDS=on` → `weather-hero-w1`; два Weather Hero: family=2, exact w1=1, scoped location=1; Retry у стані помилки + наслідок кліку; дубль циклу з `data-pw`; TC-01/TC-35 як baseline якщо доступний checkout | `test/dom.spec.ts` (standalone) + інтеграція `$byTestId`/`.with()` у root integration tests |
| 3.7 | Build-матриця: production strict vs production E2E `PE_TESTIDS=on` vs dev/default/explicit off; smoke кожного | `test/vite-plugin.spec.ts` |
| 3.8 | Документація меж: DOM-only режим лишається для інших bundlerів; webpack/Babel — майбутній адаптер (без тверджень про перевіреність) | README/docs |

### Етап 4. Пакування, приймальна матриця, документація, звіт

| # | Задача | Перевірка |
| --- | --- | --- |
| 4.1 | `npm pack` у testids; contents; bin executable із shebang; формат модулів під Node ≥ 22; без `.ts`-запуску з node_modules | ручний прогін + скрипт у звіті з exit codes |
| 4.2 | Чистий consumer без Playwright: install tarball, `npx generate-registry` no-config, browser imports CJS (`require`) і ESM (`import`), `TYPESCRIPT_MISSING` діагностика, bin під Node 22 і Bun 1.4.4 | smoke-скрипт у чистій tmp-директорії |
| 4.3 | Full package: subpaths сумісні, `generate-index` незмінний, re-export нових helpers | root `ci:check-all`, `test:types`, integration |
| 4.4 | Увесь repo pipeline: build, ci:check-all, test:types, test:unit, testids workspace tests, integration, lint — Node і Bun | локальний прогін тих самих команд, що в `tests_pipeline.yml` |
| 4.5 | Документация: `packages/testids/README.md`, `docs/test_ids.md`, root `README.md`, `CHANGELOG.md` — zero-config приклад (npm і Bun), міграція, правила key/brand/attribute/scope, CI (`generate-registry check`), семантика `PE_TESTIDS`/NODE_ENV, обмеження strict, приклади діагностик, різниця build metadata vs DOM mode | `ci:check-readme-fences` |
| 4.6 | Фінальний звіт: шляхи змін, команди перевірок із фактичними exit codes, що в межах підтримки, уточнення документа після рев'ю | звіт у PR-описі (коли буде доручення) |

## 5. План тестування нового функціоналу

Усі тести — у штатних наборах: `packages/testids/test/*.spec.ts` (playwright unit config, як зараз), type-level — root `test/types` + `tsconfig.types.json`; жодних нових test-runner'ів.

| Шар | Що покриваємо | Файл / механізм |
| --- | --- | --- |
| Типи й runtime | defineTestId static/factory/bare, `bare(0)`, nominal mismatch, plain string, literal vs generic brand, legacy `kind`, `kind:'string'`, aliases/namespace imports, значення JSX vs реєстр (побайтово), структурний бренд між двома копіями пакета, exact/prefix CSS, custom attr, CSS escaping, чинний API (`sid`…`assertNoPrefixCollisions`) без змін | `test/define-test-id.spec.ts`, `builder.spec.ts`, `selectors.spec.ts`, root `test/types` |
| CLI generate/check | no-config проєкт; усі форми імпортів і re-export; inline JSX; shared `*.testids.ts`; `--project`/`--out`/`--attribute`; порядок декларацій; байти й mtime при повторі; `check` missing → 1; typed error; JSON-діагностика; шляхи з пробілами/Unicode; дублікати path/brand/value; leaf/group; aliases в обох напрямах; порожній prefix; cycle; key samples; tuple; колізія `1`/`'1'` | `test/cli.spec.ts` (tmp fixtures + spawn bin) |
| I/O безпека | manual output, symlink, traversal, hardlink на вхід, конкурентні записи (lock → exit 3), збереження артефакту при збої/недоступі, cleanup lock | `test/cli-io.spec.ts` |
| migrate | 13 сценаріїв прототипу + legacy fixture (186 записів: шляхи/бренди/значення/55 префіксів/CSS), syntax error, unsupported → exit 2 + `incomplete`, код не виконується | `test/cli-migrate.spec.ts` |
| discover | 4 стани; shadowing; local const; forwarding; `.map()`; computed attr | `test/cli-discover.spec.ts` |
| scopes + keyCodec | `defineTestIdScope` маркер; генерація `selectorScopes`; валідація циклів/дублікатів/family; keyCodec v1 runtime+генератор (однаковий кодек), tuple-сигнатура, `-0`/`0`, Unicode-довжина | `test/registry.spec.ts`, `test/cli.spec.ts`, `test/define-test-id.spec.ts` |
| Vite strict | позитивні трансформації (JSX spread, binding, декларації, імпорти; збереження onClick/key/ref/ARIA/порядку); негативні (raw attr, business code, side effect → fail із координатами); артефакти (HTML/JS/CSS/lazy/source maps) без контрольних ID; build-матриця strict vs `PE_TESTIDS=on` vs dev/off | `test/vite-plugin.spec.ts` + fixture-app |
| Реальний DOM | 2 картки: family=2, exact W1=1, scoped location=1; Retry у помилці + клік; дубль із `data-pw`; production attr = null; E2E attr = `weather-hero-w1` | `test/dom.spec.ts`; у root — integration із `$byTestId`/`.with()` |
| Пакування | `npm pack` contents; чистий consumer без Playwright; bin Node 22 + Bun; CJS/ESM browser imports; subpaths full package; `generate-index` | smoke-скрипт + `test/ci/*` + ручний прогін у звіті |

**Критерій доказовості:** для strict-режиму зелений typecheck або grep рядка **не** є доказом — потрібні реальний DOM (Playwright) і скан артефактів. Те саме для генератора: байтове порівняння й mtime, а не «файл існує».

## 6. Матриця трасування вимог task-документа

| Вимога (розділ task doc) | Задачі плану | Тести |
| --- | --- | --- |
| §1 Публічний API, defineTestId, без JSON, kebab, kind/kindMode/sharedKind, aliases/keySamples/keyCodec/note, AST+checker, default scan, `--project/--out/--attribute`, selectors projection, scopes, `$byTestId` інтеграція | 1.1–1.8, 2.3–2.6, 2.8 | розділ 5: типи/runtime, CLI, scopes, DOM |
| §2 Семантика генерації: нормалізований запис, валідації, ключі, keyCodec v1, детермінована емісія, захист запису, режими й exit codes, migrate, discover | 1.4–1.10, 2.1–2.2 | CLI, I/O, migrate, discover |
| §3 Strict production: окремі entry points, прапор, AST-трансформ, ефекти, контракт артефакту, межа strict | 3.1–3.8 | Vite strict, DOM, артефакти |
| §4 Пакування: bin, zero-dep browser, semver subpaths, purity, ESLint приклад, CI check, README/changelog, матриця приймання | 0.1–0.4, 2.7, 4.1–4.6 | пакування, ci:check-all, docs fences |

## 7. Ризики та пом'якшення

| Ризик | Пом'якшення |
| --- | --- |
| Діапазон TypeScript Compiler API (devDep 6.x, native 7.x у root, ~6.0.2 у споживача) | задокументований діапазон + `TYPESCRIPT_MISSING`; CLI не падає на іншій major; тести з установленим TS проєкту |
| Purity module count при нових модулях | `defineTestId` усередині `builder.ts`; `registry.ts` — окремий entry; перевірка графа в CI, оновлення чисел лише з поясненням |
| CJS-bin під Node 22/Bun (no top-level await, shebang, chmod у tarball) | smoke у чистому consumer на обох рантаймах до Етапу 4 |
| Kebab-case edge cases (акроніми/цифри/Unicode) → дрейф значень при міграції | контрактні тести до будь-якої міграції; єдина `pathToValue` у builder.ts |
| keyCodec v1 сумісність із чинними серіалізаціями | незмінність оголошеної серіалізації — тест; кодек версіонується |
| Strict adapter і source maps (`sourcesContent`) | санітизація або відхилення конфіга з точним повідомленням; рішення в README |
| Недоступний checkout Info Board (еталон 186 записів, TC-01/TC-35) | self-sufficient legacy fixture у тестах; у звіті явно зазначити, який baseline перевірено |
| Продуктивність (186 записів ≈ 245 мс у прототипі; 10 000 ≈ 590 мс) | індекс префіксів; перф-тест у CLI suite; регресію ловить CI time |
| Версіонування root ↔ testids | testids 1.1.0 (мінор), root залежність `^1.1.0`, changelog фіксує різницю build metadata vs DOM mode |

## 8. Оцінки та порядок поставки (орієнтовно)

| Етап | Обсяг | Порядок |
| --- | --- | --- |
| 0 Інфраструктура | 0.5–1 день | перший коміт: package.json/tsconfig/guards зелений pipeline |
| 1 defineTestId + CLI generate/check | 3–5 днів | коміт API + коміт CLI; no-config demo на fixture |
| 2 migrate/discover/scopes/keyCodec | 3–4 дні | коміт per feature; 13 сценаріїв прототипу зелені |
| 3 strict Vite adapter | 4–6 днів | коміт plugin + fixture-app; DOM і артефакти окремо |
| 4 пакування/доки/звіт | 2–3 дні | pack-smoke, docs, changelog, звіт із exit codes |

Цифри — орієнтовні людино-дні для планування; фактичний час фіксується у звіті.

## 9. Документація (люди + агенти + CI) — реалізовано

- `packages/testids/README.md`: what's new in 1.1.0, секції defineTestId/CLI/scopes/strict Vite, повний API reference (incl. `defineTestId`, `testIdPathToValue`, `defineTestIdScope`, `testIdsPlugin`), script-usage для npm scripts.
- `docs/test_ids.md` (сайт): дзеркальна секція 1.1.0 з CI-gate і v1.1.0 API additions.
- Агент-гайд: root `AGENTS.md` (конвенції репо) + `packages/testids/AGENTS.md` (вичерпний машиночитний гайд: entry points, граматика defineTestId, повний CLI-контракт із exit codes і каталогом діагностик, generated API, scopes, strict Vite, PE_TESTIDS, CI-сніпети) — постачається в npm-tarball (`files`).
- Docs CI у GitHub Actions: `.github/workflows/docs.yml` (fence pairing усіх README/docs + docs coverage + purity guards на PR); `test/ci/check-readme-fences.sh` узагальнено на README.md, packages/testids/README.md, docs/test_ids.md; новий `test/ci/check-docs-coverage.sh` (покриття кожного runtime-експорту в README+docs, CLI-контракт в AGENTS.md) — у `ci:check-all`.

## 10. Затвердження

На затвердження виноситься: обсяг (Етапи 0–4, рамки з §0), архітектура entry points і purity-інваріанти (§2), WBS і матриця трасування (§4–§6), план тестування (§5), ризики (§7), порядок поставки (§8). Після затвердження — старт з Етапу 0, робота поетапно з локальними комітами на `version/testIds-1.1.0`; без publish/push/PR.
