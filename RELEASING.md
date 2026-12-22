# Releasing

Two packages ship from this repository, and each has its own tag:

| Tag | Package | Manifest |
|---|---|---|
| `testids-v<version>` | `@playwright-elements/testids` | `packages/testids/package.json` |
| `v<version>` | `playwright-elements` | `package.json` |

The tag has to spell the version **exactly**: `v2.0.0` publishes the framework, `testids-v2.0.0`
publishes the library, and the publish job fails when the tag and the manifest disagree. A tag with
neither prefix fails too, instead of falling back to the framework the way it used to.

The release is created on a commit, and GitHub sends `release: created` to
[`.github/workflows/publish.yml`](.github/workflows/publish.yml). Nothing publishes a tag push.

## Order

1. `@playwright-elements/testids` first. The framework depends on `^<version>` of it.
2. `playwright-elements` second. The job refuses to publish while that range does not resolve on
   the registry, so a framework released first fails instead of shipping a dependency nobody can
   install.

The range is judged by npm's `semver` package under its strict grammar: `ci:check-published-surface`,
which the job runs on every tag, refuses a commit whose library version the framework's range does
not admit. A prerelease satisfies a caret only when the floor is a prerelease of the same version, so
a library release candidate needs the framework's range to name one: `^2.1.0-rc1` admits
`2.1.0-rc1`, `2.1.0-rc2` and `2.1.0`, and `^2.0.0` admits none of the candidates.

## Before the first release: the npm side

Trusted publishing (OIDC) replaces the `NPM_TOKEN` secret, and it is configured per package on
npmjs.com, not in this repository. For **both** packages, in *Settings → Trusted publishing*:

| Field | Value |
|---|---|
| Publisher | GitHub Actions |
| Repository | `DanteUkraine/playwright-elements` |
| Workflow filename | `publish.yml` |
| Environment | empty |

`publish.yml` already has `id-token: write`. It must not gain `NODE_AUTH_TOKEN` or `NPM_TOKEN`:
the npm CLI prefers a token when it sees one, skips OIDC, and the run loses provenance. With
neither a token nor a configured trusted publisher, the publish job fails with `ENEEDAUTH` - which
is the failure this page exists to prevent.

Provenance is generated automatically on this path. The job pins Node 24.x, whose bundled npm is
above the 11.5.1 floor, so `npm publish` needs neither `--provenance` nor `publishConfig.provenance`.
If the Node minor ever drops below that floor, add the flag rather than the config key.

## The release itself

```bash
# 1. Bump the versions in both manifests, then let npm rewrite the lock:
npm install --package-lock-only
node test/ci/check-lockfile-drift.mjs      # must pass: the lock describes the manifests

# 2. Record the change and commit it. `ci:check-tree-clean` reads the git tree,
#    so the gauntlet below runs on a commit, never on a working copy.
git add package.json packages/testids/package.json package-lock.json CHANGELOG.md
git commit -m "chore(release): <version>"

# 3. The gauntlet. One command on purpose - see the note under it.
npm run test:release
```

`test:release` runs, in this order:

| Step | What it is |
|---|---|
| `npm run build` | both packages, from a clean `lib/` |
| `npm run test:types` | the type-level suite |
| `npm run test:unit` | the root suite (12 projects) |
| `npm run test:unit --workspace @playwright-elements/testids` | **the library suite**, a separate config |
| `npm run integration:test` | the integration suite (needs `npm run install:browsers` once) |
| `npm run ci:check-all` | every guard, the lockfile check included |

The library row is the point of the script: `packages/testids` has its own
Playwright config and its own script, and `ci:check-all` contains no suites at
all. The checklist used to name `npm run test:unit` alone, which is the root
suite — a release could be signed off with the library's own suite red.

`TestsPipeline` does not run on `main`: it triggers on pull requests and on pushes to
`experiment/**`. The evidence is therefore the PR run, which builds the PR's merge result - so
merge the branch **without a squash** (a merge commit or a fast-forward keeps the tree the run
verified), and tag the commit that run covered. If you want a green run on the merge commit itself,
add `push: branches: [main]` to `.github/workflows/tests_pipeline.yml` first.

The publish job trusts the tag, so the tag is the only thing standing between a red tree and the
registry - it checks the tag against the manifest, runs the tarball check
(`ci:check-published-surface`) and refuses an npm too old to attest provenance, but it does not run
the suites.

Release the library, watch the workflow, then release the framework.

## Dist-tags

The job derives the dist-tag from the version suffix:

| Version | Dist-tag |
|---|---|
| `2.0.0-rc1` | `rc` |
| `2.0.0-alpha1` / `-beta1` / `-next1` | `alpha` / `beta` / `next` |
| `2.0.0` | `latest` |

A stable version moves `latest` for that package. `latest` on `@playwright-elements/testids` and on
`playwright-elements` are independent: shipping the library does not move the framework's tag.

### The `rc` tag after a stable release

Moving `latest` does not touch `rc`, so the release candidate stays reachable long after GA.
Measured while 2.0.0 was still unreleased: the library's dist-tags were `latest=1.0.1,
rc=2.0.0-rc1`, the framework's `latest=1.20.0, rc=1.21.0-rc2`. That is what a pre-release tag is
for, and leaving it costs nothing. If the rc path should disappear instead, it is one command per
package, run after the stable publish:

```bash
npm dist-tag rm @playwright-elements/testids rc
npm dist-tag rm playwright-elements rc
```

## If a release is wrong

```bash
npm deprecate playwright-elements@2.0.0 "…"     # or @playwright-elements/testids@2.0.0
```

Unpublishing is not part of this procedure: the version stays on the registry, and the fix ships as
the next patch.
