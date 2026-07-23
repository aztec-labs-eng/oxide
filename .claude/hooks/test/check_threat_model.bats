#!/usr/bin/env bats
#
# Each test stages a synthetic worktree under a temp dir, dirties selected paths,
# runs the hook, and asserts the exit code and stderr wording.

setup() {
  ROOT="$(git rev-parse --show-toplevel)"
  HOOK="$ROOT/.claude/hooks/check_threat_model.sh"
  TABLE="$ROOT/.claude/hooks/threat_model_paths.tsv"

  WORK="$(mktemp -d -t oxide-check-threat-model.XXXXXX)"
  pushd "$WORK" >/dev/null
  git init -q
  git config user.email test@example.com
  git config user.name test
  mkdir -p .claude/hooks engineering-design-docs
  cp "$TABLE" .claude/hooks/threat_model_paths.tsv
  cp "$HOOK" .claude/hooks/check_threat_model.sh
  chmod +x .claude/hooks/check_threat_model.sh

  mkdir -p yarn-project/tee-enclave/src l1-contracts/src/core noir-projects/oxide_token_contract/src
  echo seed >engineering-design-docs/threat-model.md
  git add -A
  git -c commit.gpgsign=false commit -qm seed

  export CLAUDE_PROJECT_DIR="$WORK"
  HOOK_LOCAL=.claude/hooks/check_threat_model.sh
}

teardown() {
  popd >/dev/null || true
  rm -rf "$WORK"
}

run_hook() {
  echo '{"stop_hook_active":false}' | "$HOOK_LOCAL"
}

@test "clean tree passes" {
  run run_hook
  [ "$status" -eq 0 ]
}

@test "irrelevant path passes" {
  echo change >README.md
  run run_hook
  [ "$status" -eq 0 ]
}

@test "relevant path without a doc update blocks" {
  echo change >yarn-project/tee-enclave/src/rpc.ts
  run run_hook
  [ "$status" -eq 2 ]
  [[ "$output" == *"threat-model"* ]]
  [[ "$output" == *"enclave runtime"* ]]
}

@test "relevant path with a doc update passes" {
  echo change >yarn-project/tee-enclave/src/rpc.ts
  echo update >>engineering-design-docs/threat-model.md
  run run_hook
  [ "$status" -eq 0 ]
}

@test "test-only change passes" {
  echo change >yarn-project/tee-enclave/src/rpc.test.ts
  run run_hook
  [ "$status" -eq 0 ]
}

@test "several areas are all reported" {
  echo a >yarn-project/tee-enclave/src/rpc.ts
  echo b >l1-contracts/src/core/Caps.sol
  echo c >noir-projects/oxide_token_contract/src/main.nr
  run run_hook
  [ "$status" -eq 2 ]
  [[ "$output" == *"enclave runtime"* ]]
  [[ "$output" == *"deposit caps"* ]]
  [[ "$output" == *"L2 token"* ]]
}

@test "loop guard suppresses a second prompt" {
  echo change >yarn-project/tee-enclave/src/rpc.ts
  run bash -c "echo '{\"stop_hook_active\":true}' | $HOOK_LOCAL"
  [ "$status" -eq 0 ]
  [ -z "$output" ]
}

@test "untracked relevant file blocks" {
  echo new >l1-contracts/src/core/NewThing.sol
  run run_hook
  [ "$status" -eq 2 ]
}

@test "missing threat model document skips the check" {
  rm engineering-design-docs/threat-model.md
  echo change >yarn-project/tee-enclave/src/rpc.ts
  run run_hook
  [ "$status" -eq 0 ]
}
