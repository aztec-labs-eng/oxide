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

@test "exactly the expected twelve jobs are declared" {
  expected="build-circuits build-eif deploy-bridge notify publish-libs push-images register-enclave smoke sync-static-sites terraform-apply update-env-registry verify-tag"
  actual="$(jq -r '.jobs | keys | sort | join(" ")' "$JSON")"
  [ "$actual" = "$expected" ]
}

@test "verify-tag has no upstream dependency" {
  run jq -e '.jobs["verify-tag"] | has("needs") | not' "$JSON"
  [ "$status" -eq 0 ]
}

@test "build-circuits + build-eif fan out from verify-tag and fan in at terraform-apply" {
  # Both build jobs depend on verify-tag only (parallel).
  run jq -e '.jobs["build-circuits"].needs == "verify-tag"' "$JSON"
  [ "$status" -eq 0 ]
  run jq -e '.jobs["build-eif"].needs == "verify-tag"' "$JSON"
  [ "$status" -eq 0 ]
  # terraform-apply is gated on BOTH (failure in either blocks the deploy).
  run jq -e '(.jobs["terraform-apply"].needs | sort) == ["build-circuits","build-eif"]' "$JSON"
  [ "$status" -eq 0 ]
}

@test "job DAG matches the documented chain (post-Batch C fan-out)" {
  # Each entry is "downstream upstream"; needs may be a string or list — the
  # check below tolerates both so long as the upstream appears.
  pairs=(
    "build-circuits verify-tag"
    "build-eif verify-tag"
    "terraform-apply build-eif"
    "terraform-apply build-circuits"
    "push-images terraform-apply"
    "push-images build-eif"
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
    # `jq -c` produces a single line whether needs is a string or array, so
    # substring search covers both shapes.
    needs="$(jq -c ".jobs[\"$job\"].needs" "$JSON")"
    if [[ "$needs" != *"\"$want\""* ]]; then
      echo "Job $job: needs=$needs, expected upstream=$want" >&2
      return 1
    fi
  done
}

@test "build-circuits emits escape_door_vk_sha256 as a job output" {
  run jq -e '.jobs["build-circuits"].outputs.escape_door_vk_sha256 != null' "$JSON"
  [ "$status" -eq 0 ]
  # Canary: dropping the keccak oracle hash would silently produce a VK that
  # the Solidity verifier rejects. The bb invocation must keep the flag.
  grep -q 'oracle_hash keccak' "$YAML"
}

@test "build-eif gates on reproduce.sh and exports image/PCR0 outputs" {
  grep -q 'enclave/test/reproduce.sh' "$YAML"
  run jq -e '.jobs["build-eif"].outputs.image_id != null' "$JSON"
  [ "$status" -eq 0 ]
  run jq -e '.jobs["build-eif"].outputs.pcr0 != null' "$JSON"
  [ "$status" -eq 0 ]
  run jq -e '.jobs["build-eif"].outputs.eif_sha256 != null' "$JSON"
  [ "$status" -eq 0 ]
}

@test "push-images uses OIDC + ECR login (no static IAM creds)" {
  # Substring checks instead of structural — the precise step ordering is
  # author's choice, but the building blocks must be present.
  grep -q 'aws-actions/configure-aws-credentials' "$YAML"
  grep -q 'aws-actions/amazon-ecr-login' "$YAML"
  grep -q 'role-to-assume:' "$YAML"
  # id-token: write is required at workflow scope for OIDC to mint a token.
  run jq -e '.permissions["id-token"] == "write"' "$JSON"
  [ "$status" -eq 0 ]
}

@test "push-images is a matrix over all three ECR images" {
  # Catches accidental drop of an image variant when the matrix is edited.
  images="$(jq -r '
    .jobs["push-images"].strategy.matrix.include
    | map(.image) | sort | join(" ")
  ' "$JSON")"
  [ "$images" = "oxide-scripts oxide-tee oxide-tee-proxy" ]
}

@test "push-images sources: oxide-tee from build-eif artifact, others built inline" {
  # oxide-tee is pre-built (reproducibility gate runs upstream); the other
  # two are built from their Dockerfiles inside this job.
  tee_source="$(jq -r '
    .jobs["push-images"].strategy.matrix.include[]
    | select(.image == "oxide-tee") | .source
  ' "$JSON")"
  [ "$tee_source" = "artifact" ]

  proxy_dockerfile="$(jq -r '
    .jobs["push-images"].strategy.matrix.include[]
    | select(.image == "oxide-tee-proxy") | .dockerfile
  ' "$JSON")"
  [ "$proxy_dockerfile" = "yarn-project/tee-proxy/Dockerfile" ]

  scripts_dockerfile="$(jq -r '
    .jobs["push-images"].strategy.matrix.include[]
    | select(.image == "oxide-scripts") | .dockerfile
  ' "$JSON")"
  [ "$scripts_dockerfile" = "yarn-project/scripts/Dockerfile" ]
}

@test "push-images runs forge build for oxide-scripts (needed by ABI gen)" {
  # The scripts Dockerfile reads l1-contracts/out/ during build; without
  # `forge build` first, gen_abis emits nothing and tsc fails.
  needs_forge="$(jq -r '
    .jobs["push-images"].strategy.matrix.include[]
    | select(.image == "oxide-scripts") | .needs_forge // false
  ' "$JSON")"
  [ "$needs_forge" = "true" ]
  grep -q 'forge build' "$YAML"
}

@test "publish-libs is a matrix over the two published packages, gated by an environment" {
  # The environment gate is what lets us require manual review before any
  # @oxide/* publish lands on npm.
  run jq -e '.jobs["publish-libs"].environment == "npm-publish"' "$JSON"
  [ "$status" -eq 0 ]
  pkgs="$(jq -r '.jobs["publish-libs"].strategy.matrix.package | sort | join(" ")' "$JSON")"
  [ "$pkgs" = "@oxide/oxide-client @oxide/tee-attestation" ]
  # `--tag dev` is what the dev channel rides on; flipping this to `latest`
  # would push every dev tag to the top of every consumer's resolution graph.
  grep -q 'npm publish --tag dev --access public' "$YAML"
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
