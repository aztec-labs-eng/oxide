#!/usr/bin/env bats
#
# Structural assertions for `.github/workflows/release-dev.yml`. The next-tag
# computation itself is covered by `next_dev_tag.bats`; here we assert the
# workflow surface (triggers, permissions, helper invocation, guards).

setup() {
  REPO="$(git rev-parse --show-toplevel)"
  YAML="$REPO/.github/workflows/release-dev.yml"
  CONVERTER="$REPO/.github/workflows/test/yaml_to_json.py"
  JSON="$(mktemp -t release-dev.XXXXXX.json)"
  python3 "$CONVERTER" "$YAML" > "$JSON"
}

teardown() {
  rm -f "$JSON"
}

@test "triggers only on workflow_dispatch" {
  run jq -e '.on | has("workflow_dispatch")' "$JSON"
  [ "$status" -eq 0 ]
  run jq -e '.on | has("push") | not' "$JSON"
  [ "$status" -eq 0 ]
  run jq -e '.on | has("pull_request") | not' "$JSON"
  [ "$status" -eq 0 ]
}

@test "sha input is optional" {
  run jq -e '.on.workflow_dispatch.inputs.sha.required == false' "$JSON"
  [ "$status" -eq 0 ]
  run jq -e '.on.workflow_dispatch.inputs.sha.default == ""' "$JSON"
  [ "$status" -eq 0 ]
}

@test "concurrency group is release-dev with queueing" {
  run jq -e '.concurrency.group == "release-dev"' "$JSON"
  [ "$status" -eq 0 ]
  run jq -e '.concurrency."cancel-in-progress" == false' "$JSON"
  [ "$status" -eq 0 ]
}

@test "permissions: contents=write + actions=read + pull-requests=read" {
  run jq -e '.permissions.contents == "write"' "$JSON"
  [ "$status" -eq 0 ]
  run jq -e '.permissions.actions == "read"' "$JSON"
  [ "$status" -eq 0 ]
  run jq -e '.permissions["pull-requests"] == "read"' "$JSON"
  [ "$status" -eq 0 ]
}

@test "single job that drives the helper" {
  run jq -e '.jobs | keys | length == 1' "$JSON"
  [ "$status" -eq 0 ]
  grep -q '\.github/scripts/next-dev-tag\.sh' "$YAML"
}

@test "ancestor-of-main check is present" {
  grep -q 'git merge-base --is-ancestor' "$YAML"
}

@test "ci-required gate is present" {
  grep -q 'ci-required.yml' "$YAML"
}

@test "Version Packages PR check is a warning, not blocking" {
  # Slice the single step that handles the Version Packages PR check and
  # confirm it emits ::warning, never ::error. Otherwise an operator can't
  # cut a tag during a routine Changesets bump window.
  block="$(sed -n '/Warn.*Version Packages/,/^      - name:/p' "$YAML")"
  echo "$block" | grep -q '::warning'
  if echo "$block" | grep -q '::error'; then
    echo "Version Packages step contains ::error; expected ::warning only" >&2
    echo "$block" >&2
    return 1
  fi
}

@test "tag is created via Git Data API (Octokit) not git push" {
  # If somebody refactors to a raw `git push origin <tag>`, the resulting
  # lightweight tag would fail `cd-dev.yml`'s verify-tag gate. Catch the
  # regression here so it's a test failure rather than a deploy failure.
  grep -q 'github.rest.git.createTag' "$YAML"
  grep -q 'github.rest.git.createRef' "$YAML"
}
