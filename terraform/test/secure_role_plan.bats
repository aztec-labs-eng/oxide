#!/usr/bin/env bats
#
# Plan-time assertions for terraform/modules/secure-role. The wrapper
# enforces the same wildcard-action / missing-condition rules as the
# conftest bundle, but at module instantiation time — so the failure
# surfaces during local `terraform plan` instead of waiting for the PR
# scanner.

setup() {
  REPO="$(git rev-parse --show-toplevel)"
  FIXTURE_OK="$REPO/terraform/test/fixtures/secure_role_ok"
  FIXTURE_WILDCARD="$REPO/terraform/test/fixtures/secure_role_wildcard"
  FIXTURE_NO_COND="$REPO/terraform/test/fixtures/secure_role_no_condition"
  PLANFILE="$(mktemp -t oxide-secure-role-plan.XXXXXX.bin)"
  PLANJSON="$(mktemp -t oxide-secure-role-plan.XXXXXX.json)"
}

teardown() {
  rm -f "$PLANFILE" "$PLANJSON"
}

@test "ok fixture: plan emits role + inline policy with oxide- prefix" {
  cd "$FIXTURE_OK"
  terraform init -backend=false -input=false -no-color >/dev/null
  terraform plan -refresh=false -input=false -no-color -out="$PLANFILE" >/dev/null
  terraform show -json "$PLANFILE" >"$PLANJSON"

  name=$(jq -r '.resource_changes[] | select(.type == "aws_iam_role") | .change.after.name' "$PLANJSON")
  [ "$name" = "oxide-fixture-ok" ]

  policy_count=$(jq -r '[.resource_changes[] | select(.type == "aws_iam_role_policy")] | length' "$PLANJSON")
  [ "$policy_count" -eq 1 ]
}

@test "ok fixture: max_session_duration defaults to 3600" {
  cd "$FIXTURE_OK"
  terraform init -backend=false -input=false -no-color >/dev/null
  terraform plan -refresh=false -input=false -no-color -out="$PLANFILE" >/dev/null
  terraform show -json "$PLANFILE" >"$PLANJSON"

  jq -e '
    .resource_changes[]
    | select(.type == "aws_iam_role")
    | .change.after.max_session_duration == 3600
  ' "$PLANJSON"
}

@test "wildcard fixture: refused at plan time" {
  cd "$FIXTURE_WILDCARD"
  terraform init -backend=false -input=false -no-color >/dev/null
  run terraform plan -refresh=false -input=false -no-color
  [ "$status" -ne 0 ]
  [[ "$output" == *"wildcard action"* ]]
}

@test "no-condition fixture: refused at plan time" {
  cd "$FIXTURE_NO_COND"
  terraform init -backend=false -input=false -no-color >/dev/null
  run terraform plan -refresh=false -input=false -no-color
  [ "$status" -ne 0 ]
  [[ "$output" == *"no Condition block"* ]]
}

@test "invalid name (uppercase) rejected at validate time" {
  workdir="$(mktemp -d)"
  cat > "$workdir/main.tf" <<EOF
terraform {
  required_version = ">= 1.5.0"
  required_providers {
    aws = { source = "hashicorp/aws", version = ">= 5.40, < 7.0" }
  }
}
provider "aws" {
  region                      = "us-east-1"
  access_key                  = "test"
  secret_key                  = "test"
  skip_credentials_validation = true
  skip_requesting_account_id  = true
  skip_metadata_api_check     = true
}
data "aws_iam_policy_document" "t" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}
module "role" {
  source            = "$REPO/terraform/modules/secure-role"
  name              = "UPPER"
  description       = "x"
  trust_policy_json = data.aws_iam_policy_document.t.json
}
EOF
  cd "$workdir"
  terraform init -backend=false -input=false -no-color >/dev/null
  run terraform plan -refresh=false -input=false -no-color
  [ "$status" -ne 0 ]
  [[ "$output" == *"lowercase"* ]]
  rm -rf "$workdir"
}
