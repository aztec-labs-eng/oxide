#!/usr/bin/env bash
# PostToolUse hook: nudge Claude to drop a changeset entry when a routine
# artifact gets edited. devops.md §3.5.4.
#
# Contract:
#   - Reads PostToolUse JSON on stdin; extracts tool_input.file_path.
#   - If the path is under a routine artifact AND no .changeset/*.md mentions
#     that package yet, emit an informational message to stderr.
#   - Always exits 0. This is a nudge, never a block.
#   - Test-only paths (*.test.ts, *.test.sol, __snapshots__/, *.bats) are
#     ignored — they don't deserve a bump entry.

set -u

INPUT="$(cat 2>/dev/null || true)"
FILE_PATH=$(printf '%s' "$INPUT" | jq -r '.tool_input.file_path // empty' 2>/dev/null || echo "")
# Allow CLI-arg override (used by bats and the settings.json wiring example).
if [ -z "$FILE_PATH" ] && [ $# -ge 1 ]; then
  FILE_PATH="$1"
fi
[ -z "$FILE_PATH" ] && exit 0

REPO="${CLAUDE_PROJECT_DIR:-$(git rev-parse --show-toplevel 2>/dev/null)}"
[ -z "$REPO" ] && exit 0

# Normalize to repo-relative.
case "$FILE_PATH" in
  "$REPO"/*) rel="${FILE_PATH#$REPO/}" ;;
  /*)        rel="$FILE_PATH" ;;
  *)         rel="$FILE_PATH" ;;
esac

TABLE="$REPO/.claude/hooks/routine_artifacts.tsv"
[ ! -f "$TABLE" ] && exit 0

# Skip test-only and generated paths. Generated artifacts are downstream of
# something else; the upstream change carries the bump.
case "$rel" in
  *.test.ts|*.test.sol|*.bats) exit 0 ;;
  */__snapshots__/*) exit 0 ;;
  */generated/*) exit 0 ;;
esac

# Find matching package.
pkg=""
while IFS=$'\t' read -r pattern package; do
  case "$pattern" in
    ''|'#'*) continue ;;
  esac
  if [[ "$rel" =~ $pattern ]]; then
    pkg="$package"
    break
  fi
done <"$TABLE"
[ -z "$pkg" ] && exit 0

# Already covered by an existing changeset?
if [ -d "$REPO/.changeset" ]; then
  for f in "$REPO"/.changeset/*.md; do
    [ -f "$f" ] || continue
    [ "$(basename "$f")" = "README.md" ] && continue
    if grep -q -F "$pkg" "$f"; then
      exit 0
    fi
  done
fi

cat >&2 <<EOF
[changeset-nudge] Edited a file under $pkg ($rel).
Drop a \`.changeset/<slug>.md\` declaring the bump kind (major | minor | patch)
when you're done. The \`Stop\` hook will block session end otherwise. See
devops.md §3.5 for the full workflow.
EOF
exit 0
