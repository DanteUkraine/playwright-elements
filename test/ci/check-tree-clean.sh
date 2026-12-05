#!/bin/bash
# Tree Cleanliness Guard
#
# The suites must not write into the repository they live in. `test/**/index.ts`
# barrels used to be rewritten by the types spec on every root-suite run, so the
# tree was dirty after each run and the committed bytes depended on which test
# wrote last.
#
# Run it after the suites, on a tree that was clean before them:
#   npm run ci:check-tree-clean

set -e
cd "$(dirname "$0")/../.."

dirty="$(git status --porcelain)"
if [ -n "$dirty" ]; then
  echo "FAIL: the test run wrote into the repository:"
  printf '%s\n' "$dirty"
  echo "Generate into a temp directory instead of the checkout."
  exit 1
fi

echo "PASS: the working tree is unchanged."
