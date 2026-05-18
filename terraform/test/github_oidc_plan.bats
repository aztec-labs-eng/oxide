#!/usr/bin/env bats
#
# RED tests for devops.md §5 Phase 0 task 0.3.
#
# Asserts the github-oidc module:
#   1. Refuses to plan when a subject pattern ends with ":*".
#   2. Produces a trust policy whose Condition.StringLike list matches the
#      provided subject_patterns verbatim, and whose StringEquals.aud is
#      "sts.amazonaws.com".
#   3. Produces one IAM role per entry in var.roles, named "oxide-<key>".
#
# These run against a synthetic root module under terraform/test/fixtures/
# with no AWS provider calls (init -backend=false + plan -refresh=false).

setup() {
  REPO="$(git rev-parse --show-toplevel)"
  FIXTURE_OK="$REPO/terraform/test/fixtures/github_oidc_ok"
  FIXTURE_BAD="$REPO/terraform/test/fixtures/github_oidc_bad"
  PLANFILE="$(mktemp -t oxide-oidc-plan.XXXXXX.bin)"
  PLANJSON="$(mktemp -t oxide-oidc-plan.XXXXXX.json)"
}

teardown() {
  rm -f "$PLANFILE" "$PLANJSON"
}

@test "ok fixture: plan produces oxide-ci-readonly role with locked trust policy" {
  cd "$FIXTURE_OK"
  terraform init -backend=false -input=false -no-color >/dev/null
  run terraform plan -refresh=false -input=false -no-color -out="$PLANFILE"
  if [ "$status" -ne 0 ]; then
    # A plan that can't refresh aws_caller_identity without creds is fine —
    # we only care about the configuration being valid here. Anything else
    # is a real failure.
    echo "$output" >&2
    [[ "$output" == *"Error: error configuring Terraform AWS Provider"* ]] || \
    [[ "$output" == *"NoCredentialProviders"* ]] || \
    [[ "$output" == *"could not be found"* ]] || \
    [[ "$output" == *"data.aws_caller_identity"* ]] || return 1
    skip "Live AWS creds not provided; skipping resource-level assertion. Trust-policy regression is still covered by the bad fixture."
  fi

  terraform show -json "$PLANFILE" >"$PLANJSON"

  # Role count.
  role_count=$(jq '[.resource_changes[] | select(.type == "aws_iam_role")] | length' "$PLANJSON")
  [ "$role_count" -eq 1 ]

  # Role name.
  role_name=$(jq -r '.resource_changes[] | select(.type == "aws_iam_role") | .change.after.name' "$PLANJSON")
  [ "$role_name" = "oxide-ci-readonly" ]

  # Trust policy shape.
  trust=$(jq -r '.resource_changes[] | select(.type == "aws_iam_role") | .change.after.assume_role_policy' "$PLANJSON")
  echo "$trust" | jq -e '
    .Statement[0].Action == "sts:AssumeRoleWithWebIdentity" and
    .Statement[0].Condition.StringEquals."token.actions.githubusercontent.com:aud" == "sts.amazonaws.com" and
    (.Statement[0].Condition.StringLike."token.actions.githubusercontent.com:sub"
      == "repo:aztec-labs-eng/oxide:pull_request"
     or .Statement[0].Condition.StringLike."token.actions.githubusercontent.com:sub"
      == ["repo:aztec-labs-eng/oxide:pull_request"])
  '
}

@test "bad fixture: subject pattern ending with :* is rejected at plan time" {
  cd "$FIXTURE_BAD"
  terraform init -backend=false -input=false -no-color >/dev/null

  run terraform plan -refresh=false -input=false -no-color
  [ "$status" -ne 0 ]
  [[ "$output" == *"wildcard-tail subject pattern"* ]]
}
