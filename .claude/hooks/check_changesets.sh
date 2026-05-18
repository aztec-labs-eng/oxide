#!/usr/bin/env bash
# Stop hook: enforces the "changeset accompanies the change" workflow from
# devops.md §3.5.4.
#
# Inputs: JSON on stdin (Claude `Stop` hook protocol). We only care about
# `stop_hook_active` (loop guard).
#
# Behavior:
#   - Enumerate dirty paths via `git status --porcelain`.
#   - Map each path to a routine artifact via `routine_artifacts.tsv`.
#   - For each dirty artifact, verify a `.changeset/*.md` mentions it.
#   - Skip artifacts whose only diff is test-only / snapshot-only paths.
#   - Skip the entire check if `.changeset/` is in "initial setup" state
#     (missing, or contains only `README.md`).
#   - Exit 2 with stderr feedback if any artifact is unmatched.
#
# Test paths skipped: **/*.test.ts, **/*.test.sol, **/__snapshots__/**, and
# **/*.bats (devops infra has its own RED-test discipline; those aren't shipped).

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

TABLE="$REPO/.claude/hooks/routine_artifacts.tsv"
if [ ! -f "$TABLE" ]; then
  exit 0
fi

# Initial-setup skip: no .changeset/ dir, or it contains only README.md.
if [ ! -d "$REPO/.changeset" ]; then
  exit 0
fi
non_readme_changeset_count=$(find "$REPO/.changeset" -maxdepth 1 -type f -name '*.md' ! -name 'README.md' 2>/dev/null | wc -l | tr -d ' ')
existing_md_count=$(find "$REPO/.changeset" -maxdepth 1 -type f -name '*.md' 2>/dev/null | wc -l | tr -d ' ')
if [ "$existing_md_count" -le 1 ] && [ "$non_readme_changeset_count" -eq 0 ] && [ -f "$REPO/.changeset/README.md" ]; then
  exit 0
fi

# A path is "no-changeset" if it matches one of these regexes. Two categories:
#  - test-only: per devops.md §3.5.4, test changes don't require a bump entry.
#  - generated: derived artifacts (e.g. `terraform output -raw env_registry_json
#    > yarn-project/scripts/src/generated/env-registry.json`) are downstream of
#    something else; the upstream change carries the bump.
TEST_ONLY_REGEX='(\.test\.ts$|\.test\.sol$|/__snapshots__/|/generated/|\.bats$|\.bats\.[a-z]+$)'

# Read the routine-artifact table once into two parallel arrays.
patterns=()
packages=()
while IFS=$'\t' read -r pattern package; do
  case "$pattern" in
    ''|'#'*) continue ;;
  esac
  patterns+=("$pattern")
  packages+=("$package")
done <"$TABLE"

# Enumerate dirty paths. Combine staged + unstaged changes vs. HEAD with
# untracked-not-ignored files. `git status --porcelain` collapses untracked
# directories to their prefix, which misses files inside; the two queries
# below stay file-granular without needing -uall (which the design-check hook
# warns against on large repos).
mapfile -t dirty < <(
  { git diff --name-only HEAD 2>/dev/null
    git ls-files --others --exclude-standard 2>/dev/null
  } | sort -u
)

declare -A artifact_has_nontest=()
declare -A artifact_seen=()

for path in "${dirty[@]:-}"; do
  [ -z "$path" ] && continue
  # Find matching artifact (first match wins).
  match_pkg=""
  for i in "${!patterns[@]}"; do
    if [[ "$path" =~ ${patterns[$i]} ]]; then
      match_pkg="${packages[$i]}"
      break
    fi
  done
  [ -z "$match_pkg" ] && continue

  artifact_seen["$match_pkg"]=1
  # Is this path test-only?
  if [[ ! "$path" =~ $TEST_ONLY_REGEX ]]; then
    artifact_has_nontest["$match_pkg"]=1
  fi
done

# Artifacts that need a matching changeset = those with at least one non-test edit.
needs_changeset=()
for pkg in "${!artifact_has_nontest[@]}"; do
  needs_changeset+=("$pkg")
done

if [ "${#needs_changeset[@]}" -eq 0 ]; then
  exit 0
fi

# For each needed artifact, verify at least one .md file under .changeset mentions it.
missing=()
for pkg in "${needs_changeset[@]}"; do
  found=0
  for f in "$REPO"/.changeset/*.md; do
    [ -f "$f" ] || continue
    [ "$(basename "$f")" = "README.md" ] && continue
    if grep -q -F "$pkg" "$f"; then
      found=1
      break
    fi
  done
  if [ "$found" -eq 0 ]; then
    missing+=("$pkg")
  fi
done

if [ "${#missing[@]}" -eq 0 ]; then
  exit 0
fi

{
  echo "[changeset-check] Routine artifacts were modified but no matching .changeset/*.md entry exists:"
  for pkg in "${missing[@]}"; do
    echo "  - $pkg"
  done
  echo ""
  echo "Run \`yarn changeset\` (or hand-author a file under .changeset/) declaring the bump kind"
  echo "(major | minor | patch). See devops.md §3.5 for the full workflow."
} >&2
exit 2
