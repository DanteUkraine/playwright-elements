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

# 2. Record the change, and merge.
npm run build && npm run test:unit && npm run ci:check-all
```

Merge to `main`, wait for the `TestsPipeline` run on the merge commit to be green, and only then
create the GitHub release **on that commit**. The publish job trusts the tag, so the tag is the
only thing standing between a red tree and the registry - it runs the tarball check itself
(`ci:check-published-surface`) but not the suites.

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

## If a release is wrong

```bash
npm deprecate playwright-elements@2.0.0 "…"     # or @playwright-elements/testids@2.0.0
```

Unpublishing is not part of this procedure: the version stays on the registry, and the fix ships as
the next patch.
