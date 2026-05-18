#!/usr/bin/env bats
#
# Plan-time assertions for terraform/modules/oxide-ecr. Verifies each repo
# in the map gets the four non-negotiable defaults (immutable tags, KMS
# encryption, scan on push, lifecycle policy with retention).

setup() {
  REPO="$(git rev-parse --show-toplevel)"
  FIXTURE_OK="$REPO/terraform/test/fixtures/oxide_ecr_ok"
  PLANFILE="$(mktemp -t oxide-ecr-plan.XXXXXX.bin)"
  PLANJSON="$(mktemp -t oxide-ecr-plan.XXXXXX.json)"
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

@test "plan emits one repo + one lifecycle policy per map entry" {
  plan
  repo_count=$(jq -r '[.resource_changes[] | select(.type == "aws_ecr_repository")] | length' "$PLANJSON")
  policy_count=$(jq -r '[.resource_changes[] | select(.type == "aws_ecr_lifecycle_policy")] | length' "$PLANJSON")
  [ "$repo_count" -eq 3 ]
  [ "$policy_count" -eq 3 ]
}

@test "every repo has IMMUTABLE tag mutability" {
  plan
  count=$(jq -r '
    [.resource_changes[]
      | select(.type == "aws_ecr_repository")
      | .change.after.image_tag_mutability]
    | map(select(. == "IMMUTABLE"))
    | length
  ' "$PLANJSON")
  [ "$count" -eq 3 ]
}

@test "every repo enables scan-on-push" {
  plan
  count=$(jq -r '
    [.resource_changes[]
      | select(.type == "aws_ecr_repository")
      | .change.after.image_scanning_configuration[0].scan_on_push]
    | map(select(. == true))
    | length
  ' "$PLANJSON")
  [ "$count" -eq 3 ]
}

@test "every repo uses KMS encryption" {
  plan
  count=$(jq -r '
    [.resource_changes[]
      | select(.type == "aws_ecr_repository")
      | .change.after.encryption_configuration[0].encryption_type]
    | map(select(. == "KMS"))
    | length
  ' "$PLANJSON")
  [ "$count" -eq 3 ]
}

@test "lifecycle policy prunes untagged images after 14 days" {
  plan
  policy_doc=$(jq -r '[.resource_changes[] | select(.type == "aws_ecr_lifecycle_policy")][0].change.after.policy' "$PLANJSON")
  echo "$policy_doc" | jq -e '
    .rules[0].selection.tagStatus == "untagged"
    and .rules[0].selection.countNumber == 14
    and .rules[0].action.type == "expire"
  '
}

@test "invalid repo name (uppercase) rejected at validate time" {
  workdir="$(mktemp -d)"
  mkdir -p "$workdir/local"
  cat > "$workdir/local/main.tf" <<EOF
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
module "ecr" {
  source = "$REPO/terraform/modules/oxide-ecr"
  repositories = {
    "UPPER-NAME" = { description = "bad" }
  }
}
EOF
  cd "$workdir/local"
  terraform init -backend=false -input=false -no-color >/dev/null
  run terraform plan -refresh=false -input=false -no-color
  [ "$status" -ne 0 ]
  [[ "$output" == *"lowercase"* ]]
  rm -rf "$workdir"
}

@test "empty description rejected at validate time" {
  workdir="$(mktemp -d)"
  mkdir -p "$workdir/local"
  cat > "$workdir/local/main.tf" <<EOF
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
module "ecr" {
  source = "$REPO/terraform/modules/oxide-ecr"
  repositories = {
    "no-desc" = { description = "" }
  }
}
EOF
  cd "$workdir/local"
  terraform init -backend=false -input=false -no-color >/dev/null
  run terraform plan -refresh=false -input=false -no-color
  [ "$status" -ne 0 ]
  [[ "$output" == *"non-empty description"* ]]
  rm -rf "$workdir"
}
