#!/bin/bash
# Tree Cleanliness Guard
#
# The suites must not write into the repository they live in. `test/**/index.ts`
# barrels used to be rewritten by the types spec on every root-suite run, so the
# tree was dirty after each run and the committed bytes depended on which test
# wrote last.
#
# A dirty lockfile is a different failure with the same symptom, and it is not
# the suites: `bun install` regenerates the lock whenever a manifest moved, so
# the committed lock no longer matches `package.json`. The 2.0.0 release bumped
# a version and a dependency range, the Bun lane's plain `bun install` rewrote
# `bun.lock`, and this guard blamed the tests — the message sent the reader
# looking for a fixture with a side effect that did not exist. The three kinds
# of dirt are now separated, because each has its own fix.
#
# Run it after the suites, on a tree that was clean before them:
#   npm run ci:check-tree-clean

set -e
cd "$(dirname "$0")/../.."

dirty="$(git status --porcelain)"
if [ -z "$dirty" ]; then
  echo "PASS: the working tree is unchanged."
  exit 0
fi

# The bun version the workflow pins, so the hint cannot drift away from CI.
pinned="$(
  sed -n 's/.*bun-version: *\([0-9][0-9.]*\).*/\1/p' .github/workflows/tests_pipeline.yml 2>/dev/null | head -1 ||
    true
)"

manifests=""
locks=""
others=""
while IFS= read -r line; do
  [ -n "$line" ] || continue
  path="${line:3}"
  case "$path" in
    bun.lock | package-lock.json) locks+="$line"$'\n' ;;
    *package.json) manifests+="$line"$'\n' ;;
    *) others+="$line"$'\n' ;;
  esac
done <<< "$dirty"

status=0

if [ -n "$manifests" ]; then
  echo "FAIL: a manifest is uncommitted:"
  printf '%s' "$manifests"
  echo "Commit the manifest together with its lockfile - the install reads both, and a"
  echo "lock that predates a dependency makes every lane dirty."
  status=1
fi

if [ -n "$locks" ]; then
  echo "FAIL: a committed lockfile no longer matches the manifests:"
  printf '%s' "$locks"
  echo "The install regenerated it, which means the lock that is committed is stale."
  echo "Regenerate with the version the workflow pins and commit the result:"
  echo "  npx -y bun@${pinned:-<version from tests_pipeline.yml>} install --lockfile-only"
  echo "  npm install --package-lock-only"
  status=1
fi

if [ -n "$others" ]; then
  echo "FAIL: the test run wrote into the repository:"
  printf '%s' "$others"
  echo "Generate into a temp directory instead of the checkout."
  status=1
fi

exit "$status"
