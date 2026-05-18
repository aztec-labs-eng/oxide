#!/usr/bin/env bats
#
# Each test stages a synthetic worktree under $BATS_TMPDIR, runs the hook
# with `git status` emulated by an actual tiny git repo, and asserts the
# expected exit code + stderr wording.

setup() {
  HOOK="$(git rev-parse --show-toplevel)/.claude/hooks/check_changesets.sh"
  TABLE="$(git rev-parse --show-toplevel)/.claude/hooks/routine_artifacts.tsv"

  WORK="$(mktemp -d -t oxide-check-changesets.XXXXXX)"
  pushd "$WORK" >/dev/null
  git init -q
  git config user.email test@example.com
  git config user.name test
  mkdir -p .claude/hooks
  cp "$TABLE" .claude/hooks/routine_artifacts.tsv
  cp "$HOOK" .claude/hooks/check_changesets.sh
  chmod +x .claude/hooks/check_changesets.sh
  # Bootstrap commit so `git status` works.
  echo seed > seed.txt
  git add seed.txt
  git -c commit.gpgsign=false commit -qm seed

  export CLAUDE_PROJECT_DIR="$WORK"
}

teardown() {
  popd >/dev/null || true
  rm -rf "$WORK"
}

run_hook() {
  echo '{"stop_hook_active": false}' | ./.claude/hooks/check_changesets.sh
}

@test "(a) clean working tree → exit 0" {
  run run_hook
  [ "$status" -eq 0 ]
}

@test "(b) tee-attestation modified, no changeset → exit 2 with expected wording" {
  mkdir -p yarn-project/tee-attestation/src
  echo 'export const x = 1;' > yarn-project/tee-attestation/src/index.ts
  # Initial-setup escape hatch must NOT apply here, so seed a non-README changeset
  # placeholder to simulate post-init state.
  mkdir -p .changeset
  echo '# changesets' > .changeset/README.md
  echo '# placeholder bumping a different package' > .changeset/other.md
  cat > .changeset/other.md <<'EOF'
---
"@oxide/oxide-client": minor
---
unrelated
EOF

  run run_hook
  [ "$status" -eq 2 ]
  [[ "$output" == *"@oxide/tee-attestation"* ]]
  [[ "$output" == *"changeset"* ]]
}

@test "(c) tee-attestation modified, matching changeset present → exit 0" {
  mkdir -p yarn-project/tee-attestation/src
  echo 'export const x = 1;' > yarn-project/tee-attestation/src/index.ts
  mkdir -p .changeset
  echo '# changesets' > .changeset/README.md
  cat > .changeset/feat-foo.md <<'EOF'
---
"@oxide/tee-attestation": minor
---
add the foo helper
EOF

  run run_hook
  [ "$status" -eq 0 ]
}

@test "(d) test-only modification under routine path → exit 0" {
  mkdir -p yarn-project/tee-attestation/src
  echo 'test();' > yarn-project/tee-attestation/src/attestation.test.ts
  mkdir -p .changeset
  echo '# changesets' > .changeset/README.md

  run run_hook
  [ "$status" -eq 0 ]
}

@test "initial-setup state (.changeset has only README.md) → exit 0 even when artifact dirty" {
  mkdir -p yarn-project/tee-attestation/src
  echo 'export const x = 1;' > yarn-project/tee-attestation/src/index.ts
  mkdir -p .changeset
  echo '# changesets' > .changeset/README.md

  run run_hook
  [ "$status" -eq 0 ]
}

@test "no .changeset directory at all → exit 0 (pre-init state)" {
  mkdir -p yarn-project/tee-attestation/src
  echo 'export const x = 1;' > yarn-project/tee-attestation/src/index.ts

  run run_hook
  [ "$status" -eq 0 ]
}

@test "generated artifact under routine path → exit 0 (derived, not authored)" {
  mkdir -p yarn-project/oxide-client/src/generated
  echo '{"schema_version": "1"}' > yarn-project/oxide-client/src/generated/env-registry.json
  mkdir -p .changeset
  echo '# changesets' > .changeset/README.md

  run run_hook
  [ "$status" -eq 0 ]
}

@test "stop_hook_active loop guard → exit 0" {
  mkdir -p yarn-project/tee-attestation/src
  echo 'export const x = 1;' > yarn-project/tee-attestation/src/index.ts
  mkdir -p .changeset
  echo '# changesets' > .changeset/README.md
  cat > .changeset/other.md <<'EOF'
---
"@oxide/oxide-client": minor
---
unrelated
EOF

  run bash -c "echo '{\"stop_hook_active\": true}' | ./.claude/hooks/check_changesets.sh"
  [ "$status" -eq 0 ]
}

@test "multiple routine artifacts dirty, one matched → exit 2, only unmatched listed" {
  mkdir -p yarn-project/tee-attestation/src yarn-project/oxide-client/src
  echo 'export const a = 1;' > yarn-project/tee-attestation/src/a.ts
  echo 'export const b = 2;' > yarn-project/oxide-client/src/b.ts
  mkdir -p .changeset
  echo '# changesets' > .changeset/README.md
  cat > .changeset/feat.md <<'EOF'
---
"@oxide/tee-attestation": minor
---
attestation change
EOF

  run run_hook
  [ "$status" -eq 2 ]
  [[ "$output" == *"@oxide/oxide-client"* ]]
  # The matched one shouldn't be in the missing list.
  [[ "$output" != *"- @oxide/tee-attestation"* ]]
}
