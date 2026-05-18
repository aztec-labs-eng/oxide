#!/usr/bin/env bats
#
# Run the conftest bundle (terraform/policies/) against hand-rolled JSON
# fixtures that mimic `terraform show -json` output. Skips if conftest isn't
# installed locally — CI installs it via .github/workflows/ci-terraform.yml.

setup() {
  REPO="$(git rev-parse --show-toplevel)"
  POLICIES="$REPO/terraform/policies"
  FIXTURES="$REPO/terraform/test/fixtures/policies_input"
  if ! command -v conftest >/dev/null 2>&1; then
    skip "conftest not installed locally; CI installs it via ci-terraform.yml"
  fi
}

@test "iam: wildcard action is denied" {
  run conftest test --no-color --all-namespaces -p "$POLICIES" "$FIXTURES/iam_wildcard_action.json"
  [ "$status" -ne 0 ]
  [[ "$output" == *"wildcard action"* ]]
}

@test "iam: wildcard Resource is denied" {
  run conftest test --no-color --all-namespaces -p "$POLICIES" "$FIXTURES/iam_wildcard_resource.json"
  [ "$status" -ne 0 ]
  [[ "$output" == *"wildcard Resource"* ]]
}

@test "iam: missing Condition block is denied" {
  run conftest test --no-color --all-namespaces -p "$POLICIES" "$FIXTURES/iam_missing_condition.json"
  [ "$status" -ne 0 ]
  [[ "$output" == *"no Condition block"* ]]
}

@test "iam: well-formed policy passes" {
  run conftest test --no-color --all-namespaces -p "$POLICIES" "$FIXTURES/iam_ok.json"
  [ "$status" -eq 0 ]
}

@test "iam: Sid escape hatch lets wildcard through" {
  run conftest test --no-color --all-namespaces -p "$POLICIES" "$FIXTURES/iam_wildcard_with_escape.json"
  [ "$status" -eq 0 ]
}

@test "s3: bucket without encryption is denied" {
  run conftest test --no-color --all-namespaces -p "$POLICIES" "$FIXTURES/s3_missing_encryption.json"
  [ "$status" -ne 0 ]
  [[ "$output" == *"server-side-encryption-configuration"* ]]
}

@test "s3: non-whitelisted public bucket is denied" {
  run conftest test --no-color --all-namespaces -p "$POLICIES" "$FIXTURES/s3_public_unwhitelisted.json"
  [ "$status" -ne 0 ]
  [[ "$output" == *"public-access-block"* ]]
}

@test "s3: env-registry bucket (whitelisted) may have public access" {
  run conftest test --no-color --all-namespaces -p "$POLICIES" "$FIXTURES/s3_public_whitelisted.json"
  [ "$status" -eq 0 ]
}
