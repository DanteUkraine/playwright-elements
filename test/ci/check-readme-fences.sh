#!/bin/bash
# Markdown Fence Pairing Check
#
# Checks that all code fences in the given markdown files are properly paired.
# Previously, a missing closing fence caused the entire Test IDs section
# to render with inverted formatting (headings as code, examples as prose).
#
# Usage: check-readme-fences.sh [file ...]   (default: all published docs)

set -e

# Change to project root
cd "$(dirname "$0")/../.."

FILES=("$@")
if [ ${#FILES[@]} -eq 0 ]; then
  FILES=(README.md packages/testids/README.md docs/test_ids.md)
fi

check_file() {
  local FILE="$1"
  echo "------------------------------------------"
  echo "Checking ${FILE}"
  echo "------------------------------------------"

  if [ ! -f "$FILE" ]; then
    echo "❌ FAILED: ${FILE} not found"
    return 1
  fi

  # Opening fences have language tags: ```ts, ```tsx, ```json, etc.
  local OPENING_FENCES CLOSING_FENCES
  OPENING_FENCES=$(grep -c -e '^```[a-zA-Z]' "$FILE" || true)
  # Closing fences are bare: ```
  CLOSING_FENCES=$(grep -c '^```$' "$FILE" || true)

  echo "Opening fences (language-tagged): ${OPENING_FENCES}"
  echo "Closing fences (bare): ${CLOSING_FENCES}"

  if [ "$OPENING_FENCES" -ne "$CLOSING_FENCES" ]; then
    echo "❌ FAILED: ${FILE} fence count mismatch (opening ${OPENING_FENCES}, closing ${CLOSING_FENCES})"
    return 1
  fi
  echo "✅ Fence counts match"

  # A language-tagged fence must never appear while a block is open, and no
  # block may remain open at EOF.
  local AWK_SCRIPT_FILE AWK_RESULT
  AWK_SCRIPT_FILE=$(mktemp)
  cat > "$AWK_SCRIPT_FILE" <<'AWKEOF'
BEGIN { inside = 0; bad = 0; }
/^```/ {
  lang = substr($0, 4);
  if (!inside) { inside = 1; openline = NR; }
  else {
    if (lang != "") {
      printf "line %d: fence tagged \"%s\" closes the block opened at line %d — that block was never closed\n", NR, lang, openline;
      bad = 1;
    }
    inside = 0;
  }
}
END {
  if (inside) { printf "unclosed fence at EOF (opened line %d)\n", openline; bad = 1; }
  exit bad;
}
AWKEOF
  AWK_RESULT=$(awk -f "$AWK_SCRIPT_FILE" "$FILE" 2>&1 || true)
  rm "$AWK_SCRIPT_FILE"

  if [ -n "$AWK_RESULT" ]; then
    echo "❌ FAILED: ${FILE} fence pairing is incorrect"
    echo "$AWK_RESULT"
    return 1
  fi
  echo "✅ All fences are properly paired"
  return 0
}

echo "=========================================="
echo "Markdown Fence Pairing Check"
echo "=========================================="
echo ""

FAILED=0
for FILE in "${FILES[@]}"; do
  if ! check_file "$FILE"; then
    FAILED=1
  fi
done

# Root-README-specific regression checks (only when README.md is checked)
if printf '%s\n' "${FILES[@]}" | grep -qx 'README.md'; then
  echo "------------------------------------------"
  echo "Root README regression checks"
  echo "------------------------------------------"
  LINE_137=$(sed -n '137p' README.md)
  if [ "$LINE_137" = "\`\`\`" ]; then
    echo "❌ FAILED: Orphaned bare fence at line 137"
    FAILED=1
  else
    echo "✅ No orphaned bare fence at line 137"
  fi
fi

echo ""
if [ "$FAILED" -ne 0 ]; then
  echo "=========================================="
  echo "❌ FAILED: fence checks failed"
  echo "=========================================="
  exit 1
fi
echo "=========================================="
echo "✅ SUCCESS: all fences are correct"
echo "=========================================="
exit 0
