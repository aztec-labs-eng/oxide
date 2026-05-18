#!/usr/bin/env bats
#
# Plan-time assertions for terraform/modules/ssm-params.

setup() {
  REPO="$(git rev-parse --show-toplevel)"
  FIXTURE_OK="$REPO/terraform/test/fixtures/ssm_params_ok"
  FIXTURE_BAD="$REPO/terraform/test/fixtures/ssm_params_bad_securestring"
  PLANFILE="$(mktemp -t oxide-ssm-plan.XXXXXX.bin)"
  PLANJSON="$(mktemp -t oxide-ssm-plan.XXXXXX.json)"
}

teardown() {
  rm -f "$PLANFILE" "$PLANJSON"
}

plan_ok() {
  cd "$FIXTURE_OK"
  terraform init -backend=false -input=false -no-color >/dev/null
  terraform plan -refresh=false -input=false -no-color -out="$PLANFILE" >/dev/null
  terraform show -json "$PLANFILE" >"$PLANJSON"
}

@test "plan emits one aws_ssm_parameter per map entry" {
  plan_ok
  count=$(jq -r '[.resource_changes[] | select(.type == "aws_ssm_parameter")] | length' "$PLANJSON")
  [ "$count" -eq 3 ]
}

@test "names are forced to /oxide/<env>/<key>" {
  plan_ok
  names=$(jq -r '[.resource_changes[] | select(.type == "aws_ssm_parameter") | .change.after.name] | sort | join(",")' "$PLANJSON")
  [ "$names" = "/oxide/fixture/l1/chain-id,/oxide/fixture/l1/rpc-url,/oxide/fixture/l2/aztec-version" ]
}

@test "all parameters default to type=String unless overridden" {
  plan_ok
  count=$(jq -r '[.resource_changes[] | select(.type == "aws_ssm_parameter" and .change.after.type == "String")] | length' "$PLANJSON")
  [ "$count" -eq 3 ]
}

@test "advanced-tier parameter is recognized" {
  plan_ok
  jq -e '
    .resource_changes[]
    | select(.change.after.name == "/oxide/fixture/l2/aztec-version")
    | .change.after.tier == "Advanced"
  ' "$PLANJSON"
}

@test "SecureString parameter is rejected" {
  cd "$FIXTURE_BAD"
  terraform init -backend=false -input=false -no-color >/dev/null
  run terraform plan -refresh=false -input=false -no-color
  [ "$status" -ne 0 ]
  [[ "$output" == *"SecureString"* ]]
}

@test "empty env rejected at validate time" {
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
module "p" {
  source     = "$REPO/terraform/modules/ssm-params"
  env        = ""
  parameters = {}
}
EOF
  cd "$workdir"
  terraform init -backend=false -input=false -no-color >/dev/null
  run terraform plan -refresh=false -input=false -no-color
  [ "$status" -ne 0 ]
  [[ "$output" == *"lowercase"* ]]
  rm -rf "$workdir"
}
