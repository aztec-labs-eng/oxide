#!/usr/bin/env bash
#
# Stop hook. Asks whether engineering-design-docs/threat-model.md still describes
# reality after a change to code the document makes claims about.
#
# Inputs: JSON on stdin (Claude `Stop` hook protocol). Only `stop_hook_active` is
# read, as a loop guard — the prompt fires once per session, never repeatedly.
#
# Behavior:
#   - Enumerate dirty paths via git (same method as check_changesets.sh).
#   - Map each path to a threat-model area via `threat_model_paths.tsv`.
#   - Skip test-only paths; a test change cannot invalidate a threat claim.
#   - Exit 0 if the threat model is dirty too, or if nothing relevant changed.
#   - Otherwise exit 2 with stderr feedback naming the affected areas.
#
# Deciding that a change has no threat-model impact is a legitimate outcome. The
# loop guard means answering that costs one extra turn and nothing more.

set -u

INPUT="$(cat)"
STOP_ACTIVE="$(printf '%s' "$INPUT" | jq -r '.stop_hook_active // false' 2>/dev/null || echo false)"
if [ "$STOP_ACTIVE" = "true" ]; then
  exit 0
fi

REPO="${CLAUDE_PROJECT_DIR:-$(git rev-parse --show-toplevel 2>/dev/null)}"
if [ -z "$REPO" ] || [ ! -d "$REPO/.git" ]; then
  exit 0
fi
cd "$REPO" || exit 0

TABLE="$REPO/.claude/hooks/threat_model_paths.tsv"
DOC="engineering-design-docs/threat-model.md"

# Nothing to keep in sync if the table or the document is absent.
if [ ! -f "$TABLE" ] || [ ! -f "$REPO/$DOC" ]; then
  exit 0
fi

# Test-only edits cannot invalidate a threat claim. Same categories as
# check_changesets.sh, minus `generated/`: a regenerated verifier is exactly the
# kind of change the threat model cares about.
TEST_ONLY_REGEX='(\.test\.ts$|\.test\.sol$|/__snapshots__/|\.bats$|\.bats\.[a-z]+$|/test/)'

patterns=()
areas=()
while IFS=$'\t' read -r pattern area; do
  case "$pattern" in
    '' | '#'*) continue ;;
  esac
  patterns+=("$pattern")
  areas+=("$area")
done <"$TABLE"

# Staged + unstaged vs HEAD, plus untracked-not-ignored. `git status --porcelain`
# collapses untracked directories to their prefix, so these two queries are used
# instead to stay file-granular.
mapfile -t dirty < <(
  {
    git diff --name-only HEAD 2>/dev/null
    git ls-files --others --exclude-standard 2>/dev/null
  } | sort -u
)

doc_touched=0
declare -A hit_areas=()

for path in "${dirty[@]:-}"; do
  [ -z "$path" ] && continue
  if [ "$path" = "$DOC" ]; then
    doc_touched=1
    continue
  fi
  [[ "$path" =~ $TEST_ONLY_REGEX ]] && continue
  for i in "${!patterns[@]}"; do
    if [[ "$path" =~ ${patterns[$i]} ]]; then
      hit_areas["${areas[$i]}"]=1
      break
    fi
  done
done

if [ "$doc_touched" -eq 1 ] || [ "${#hit_areas[@]}" -eq 0 ]; then
  exit 0
fi

{
  echo "[threat-model] Code the threat model makes claims about changed, but $DOC did not."
  echo ""
  echo "Affected areas:"
  for area in "${!hit_areas[@]}"; do
    echo "  - $area"
  done
  echo ""
  echo "Check whether any threat entry, status tag ([MITIGATED] / [RESIDUAL] / [VERIFY]),"
  echo "invariant, or item in §3 Priorities is now wrong, and update it in the same change."
  echo "Write the update declaratively: describe the system as it now is, not what changed."
  echo "If the change genuinely has no threat-model impact, say so and stop again."
} >&2
exit 2
