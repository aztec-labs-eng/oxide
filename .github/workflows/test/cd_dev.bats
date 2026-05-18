#!/usr/bin/env bats
#
# Structural assertions for `.github/workflows/cd-dev.yml`. Catches the things
# a workflow author can easily get wrong silently: trigger scope, concurrency
# (queued vs cancelled), and the eleven-step deploy chain ordering.

setup() {
  REPO="$(git rev-parse --show-toplevel)"
  YAML="$REPO/.github/workflows/cd-dev.yml"
  CONVERTER="$REPO/.github/workflows/test/yaml_to_json.py"
  JSON="$(mktemp -t cd-dev.XXXXXX.json)"
  python3 "$CONVERTER" "$YAML" > "$JSON"
}

teardown() {
  rm -f "$JSON"
}

@test "triggers only on push of dev-* tags" {
  run jq -e '(.on.push.tags // []) | index("dev-*") != null' "$JSON"
  [ "$status" -eq 0 ]
  run jq -e '.on | has("pull_request") | not' "$JSON"
  [ "$status" -eq 0 ]
  run jq -e '.on | has("workflow_dispatch") | not' "$JSON"
  [ "$status" -eq 0 ]
}

@test "concurrency group is deploy-dev with queueing (cancel-in-progress: false)" {
  run jq -e '.concurrency.group == "deploy-dev"' "$JSON"
  [ "$status" -eq 0 ]
  run jq -e '.concurrency."cancel-in-progress" == false' "$JSON"
  [ "$status" -eq 0 ]
}

@test "top-level permissions are read-only at the orchestrator level" {
  # Individual jobs may widen scope later; the umbrella stays read.
  run jq -e '.permissions.contents == "read"' "$JSON"
  [ "$status" -eq 0 ]
  run jq -e '.permissions.actions == "read"' "$JSON"
  [ "$status" -eq 0 ]
}

@test "exactly the expected eleven jobs are declared" {
  expected="build-eif deploy-bridge notify publish-libs push-images register-enclave smoke sync-static-sites terraform-apply update-env-registry verify-tag"
  actual="$(jq -r '.jobs | keys | sort | join(" ")' "$JSON")"
  [ "$actual" = "$expected" ]
}

@test "verify-tag has no upstream dependency" {
  run jq -e '.jobs["verify-tag"] | has("needs") | not' "$JSON"
  [ "$status" -eq 0 ]
}

@test "job DAG is the documented linear chain" {
  # Each entry is "downstream upstream"; needs may be a string or list.
  pairs=(
    "build-eif verify-tag"
    "terraform-apply build-eif"
    "push-images terraform-apply"
    "publish-libs push-images"
    "deploy-bridge publish-libs"
    "register-enclave deploy-bridge"
    "sync-static-sites register-enclave"
    "update-env-registry sync-static-sites"
    "smoke update-env-registry"
    "notify smoke"
  )
  for pair in "${pairs[@]}"; do
    # shellcheck disable=SC2086
    set -- $pair
    job="$1"
    want="$2"
    needs="$(jq -r ".jobs[\"$job\"].needs" "$JSON")"
    if [[ "$needs" != "$want" && "$needs" != *"$want"* ]]; then
      echo "Job $job: needs=$needs, expected upstream=$want" >&2
      return 1
    fi
  done
}

@test "verify-tag re-checks signed annotated tag (the gate against hand-pushed tags)" {
  # Defensive: if the verify-tag step block stops checking
  # `.verification.verified`, a hand-pushed tag bypassing release-dev.yml
  # would deploy. The grep here is a coarse but reliable canary.
  grep -q 'verification.verified' "$YAML"
  grep -q 'object.type' "$YAML"
}

@test "verify-tag re-checks ci-required is green on tag commit" {
  grep -q 'ci-required.yml' "$YAML"
}

@test "verify-tag enforces tag-name regex" {
  grep -qE 'dev-\[0-9\]\{4\}\\.\[0-9\]\{2\}\\.\[0-9\]\{2\}' "$YAML"
}
