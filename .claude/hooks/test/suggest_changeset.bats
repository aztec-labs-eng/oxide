#!/usr/bin/env bats
#
# Asserts the PostToolUse hook is purely informational (always exit 0) and
# emits the nudge only when:
#  - the edited path maps to a routine artifact, AND
#  - no .changeset/*.md mentions that package yet, AND
#  - the path is not test-only.

setup() {
  HOOK="$(git rev-parse --show-toplevel)/.claude/hooks/suggest_changeset.sh"
  TABLE="$(git rev-parse --show-toplevel)/.claude/hooks/routine_artifacts.tsv"

  WORK="$(mktemp -d -t oxide-suggest-cs.XXXXXX)"
  pushd "$WORK" >/dev/null
  git init -q
  git config user.email t@x.y
  git config user.name t
  mkdir -p .claude/hooks
  cp "$TABLE" .claude/hooks/routine_artifacts.tsv
  cp "$HOOK" .claude/hooks/suggest_changeset.sh
  chmod +x .claude/hooks/suggest_changeset.sh

  export CLAUDE_PROJECT_DIR="$WORK"
}

teardown() {
  popd >/dev/null || true
  rm -rf "$WORK"
}

run_hook_stdin() {
  echo "$1" | ./.claude/hooks/suggest_changeset.sh
}

@test "routine-artifact edit → nudge on stderr, exit 0" {
  run bash -c "echo '{\"tool_input\": {\"file_path\": \"$WORK/yarn-project/tee-attestation/src/index.ts\"}}' | ./.claude/hooks/suggest_changeset.sh"
  [ "$status" -eq 0 ]
  [[ "$output" == *"changeset-nudge"* ]]
  [[ "$output" == *"@oxide/tee-attestation"* ]]
}

@test "non-routine path → no nudge, exit 0" {
  run bash -c "echo '{\"tool_input\": {\"file_path\": \"$WORK/l1-contracts/src/core/OxidePortal.sol\"}}' | ./.claude/hooks/suggest_changeset.sh"
  [ "$status" -eq 0 ]
  [ -z "$output" ]
}

@test "test-only path under routine artifact → no nudge, exit 0" {
  run bash -c "echo '{\"tool_input\": {\"file_path\": \"$WORK/yarn-project/tee-attestation/src/attestation.test.ts\"}}' | ./.claude/hooks/suggest_changeset.sh"
  [ "$status" -eq 0 ]
  [ -z "$output" ]
}

@test "matching changeset already exists → no nudge, exit 0" {
  mkdir -p .changeset
  cat > .changeset/feat-foo.md <<'EOF'
---
"@oxide/tee-attestation": minor
---
add foo
EOF
  run bash -c "echo '{\"tool_input\": {\"file_path\": \"$WORK/yarn-project/tee-attestation/src/index.ts\"}}' | ./.claude/hooks/suggest_changeset.sh"
  [ "$status" -eq 0 ]
  [ -z "$output" ]
}

@test "generated artifact under routine path → no nudge, exit 0" {
  run bash -c "echo '{\"tool_input\": {\"file_path\": \"$WORK/yarn-project/oxide-client/src/generated/env-registry.json\"}}' | ./.claude/hooks/suggest_changeset.sh"
  [ "$status" -eq 0 ]
  [ -z "$output" ]
}

@test "missing file_path → exit 0 silently" {
  run bash -c "echo '{}' | ./.claude/hooks/suggest_changeset.sh"
  [ "$status" -eq 0 ]
  [ -z "$output" ]
}

@test "CLI-arg invocation also works (settings.json passes \$FILE_PATH)" {
  run bash -c "echo '{}' | ./.claude/hooks/suggest_changeset.sh '$WORK/yarn-project/oxide-client/src/index.ts'"
  [ "$status" -eq 0 ]
  [[ "$output" == *"@oxide/oxide-client"* ]]
}
