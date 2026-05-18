#!/usr/bin/env bats
#
# Plan-time assertions for terraform/modules/secrets. The secret VALUE is
# deliberately not under terraform; this suite checks the metadata + the
# resource-policy emission.

setup() {
  REPO="$(git rev-parse --show-toplevel)"
  FIXTURE_OK="$REPO/terraform/test/fixtures/secrets_ok"
  PLANFILE="$(mktemp -t oxide-secrets-plan.XXXXXX.bin)"
  PLANJSON="$(mktemp -t oxide-secrets-plan.XXXXXX.json)"
}

teardown() {
  rm -f "$PLANFILE" "$PLANJSON"
}

plan() {
  cd "$FIXTURE_OK"
  terraform init -backend=false -input=false -no-color >/dev/null
  terraform plan -refresh=false -input=false -no-color -out="$PLANFILE" >/dev/null
  terraform show -json "$PLANFILE" >"$PLANJSON"
}

@test "plan emits one aws_secretsmanager_secret + one secret policy" {
  plan
  secret_count=$(jq -r '[.resource_changes[] | select(.type == "aws_secretsmanager_secret")] | length' "$PLANJSON")
  policy_count=$(jq -r '[.resource_changes[] | select(.type == "aws_secretsmanager_secret_policy")] | length' "$PLANJSON")
  [ "$secret_count" -eq 1 ]
  [ "$policy_count" -eq 1 ]
}

@test "secret name is the var.name verbatim" {
  plan
  name=$(jq -r '.resource_changes[] | select(.type == "aws_secretsmanager_secret") | .change.after.name' "$PLANJSON")
  [ "$name" = "oxide/fixture/bridge-deployer-key" ]
}

@test "secret uses the provided KMS key" {
  plan
  jq -e '
    .resource_changes[]
    | select(.type == "aws_secretsmanager_secret")
    | .change.after.kms_key_id | startswith("arn:aws:kms:")
  ' "$PLANJSON"
}

@test "recovery window defaults to 30 days" {
  plan
  jq -e '
    .resource_changes[]
    | select(.type == "aws_secretsmanager_secret")
    | .change.after.recovery_window_in_days == 30
  ' "$PLANJSON"
}

@test "secret VALUE is NEVER in the plan" {
  plan
  # No aws_secretsmanager_secret_version resource should appear in this
  # module — the value is set out-of-band via put-secret-value.
  count=$(jq -r '[.resource_changes[] | select(.type == "aws_secretsmanager_secret_version")] | length' "$PLANJSON")
  [ "$count" -eq 0 ]
}

@test "resource policy grants GetSecretValue + DescribeSecret to the reader" {
  plan
  policy_doc=$(jq -r '.resource_changes[] | select(.type == "aws_secretsmanager_secret_policy") | .change.after.policy' "$PLANJSON")
  echo "$policy_doc" | jq -e '
    .Statement[0].Effect == "Allow"
    and (.Statement[0].Action | type) == "array"
    and (.Statement[0].Action | index("secretsmanager:GetSecretValue") != null)
    and (.Statement[0].Action | index("secretsmanager:DescribeSecret") != null)
  '
}

@test "invalid name (missing env segment) rejected at validate time" {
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
module "s" {
  source      = "$REPO/terraform/modules/secrets"
  name        = "not-conforming"
  description = "x"
}
EOF
  cd "$workdir"
  terraform init -backend=false -input=false -no-color >/dev/null
  run terraform plan -refresh=false -input=false -no-color
  [ "$status" -ne 0 ]
  [[ "$output" == *"oxide/<env>/<purpose>"* ]]
  rm -rf "$workdir"
}

@test "recovery window of 3 days rejected (foot-gun band)" {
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
module "s" {
  source                  = "$REPO/terraform/modules/secrets"
  name                    = "oxide/fixture/bad"
  description             = "x"
  recovery_window_in_days = 3
}
EOF
  cd "$workdir"
  terraform init -backend=false -input=false -no-color >/dev/null
  run terraform plan -refresh=false -input=false -no-color
  [ "$status" -ne 0 ]
  [[ "$output" == *"recovery_window_in_days"* ]]
  rm -rf "$workdir"
}
