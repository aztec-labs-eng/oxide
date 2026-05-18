#!/usr/bin/env bats
#
# Plan-time assertions for terraform/modules/secure-bucket. Confirms that
# every secure-bucket instantiation produces the four ancillary resources
# (versioning, encryption, public-access-block, ownership) with the values
# we depend on.

setup() {
  REPO="$(git rev-parse --show-toplevel)"
  FIXTURE_OK="$REPO/terraform/test/fixtures/secure_bucket_ok"
  PLANFILE="$(mktemp -t oxide-secure-bucket-plan.XXXXXX.bin)"
  PLANJSON="$(mktemp -t oxide-secure-bucket-plan.XXXXXX.json)"
}

teardown() {
  rm -f "$PLANFILE" "$PLANJSON"
}

@test "ok fixture: plan emits bucket + four ancillary resources" {
  cd "$FIXTURE_OK"
  terraform init -backend=false -input=false -no-color >/dev/null
  terraform plan -refresh=false -input=false -no-color -out="$PLANFILE" >/dev/null
  terraform show -json "$PLANFILE" >"$PLANJSON"

  required=(
    "module.bucket.aws_s3_bucket.this"
    "module.bucket.aws_s3_bucket_versioning.this"
    "module.bucket.aws_s3_bucket_server_side_encryption_configuration.this"
    "module.bucket.aws_s3_bucket_public_access_block.this"
    "module.bucket.aws_s3_bucket_ownership_controls.this"
  )
  for addr in "${required[@]}"; do
    found=$(jq -r --arg a "$addr" '
      [ .resource_changes[]? | select(.address == $a) ] | length
    ' "$PLANJSON")
    if [ "$found" -eq 0 ]; then
      echo "Missing planned resource: $addr" >&2
      return 1
    fi
  done
}

@test "ok fixture: public-access block has all four toggles=true" {
  cd "$FIXTURE_OK"
  terraform init -backend=false -input=false -no-color >/dev/null
  terraform plan -refresh=false -input=false -no-color -out="$PLANFILE" >/dev/null
  terraform show -json "$PLANFILE" >"$PLANJSON"

  jq -e '
    .resource_changes[]
    | select(.address == "module.bucket.aws_s3_bucket_public_access_block.this")
    | .change.after
    | .block_public_acls == true
      and .block_public_policy == true
      and .ignore_public_acls == true
      and .restrict_public_buckets == true
  ' "$PLANJSON"
}

@test "ok fixture: versioning is Enabled" {
  cd "$FIXTURE_OK"
  terraform init -backend=false -input=false -no-color >/dev/null
  terraform plan -refresh=false -input=false -no-color -out="$PLANFILE" >/dev/null
  terraform show -json "$PLANFILE" >"$PLANJSON"

  jq -e '
    .resource_changes[]
    | select(.address == "module.bucket.aws_s3_bucket_versioning.this")
    | .change.after.versioning_configuration[0].status == "Enabled"
  ' "$PLANJSON"
}

@test "ok fixture: SSE uses aws:kms and a fully-qualified key ARN" {
  cd "$FIXTURE_OK"
  terraform init -backend=false -input=false -no-color >/dev/null
  terraform plan -refresh=false -input=false -no-color -out="$PLANFILE" >/dev/null
  terraform show -json "$PLANFILE" >"$PLANJSON"

  jq -e '
    .resource_changes[]
    | select(.address == "module.bucket.aws_s3_bucket_server_side_encryption_configuration.this")
    | .change.after.rule[0].apply_server_side_encryption_by_default[0]
    | .sse_algorithm == "aws:kms"
      and (.kms_master_key_id | startswith("arn:aws:kms:"))
  ' "$PLANJSON"
}

@test "ok fixture: ownership is BucketOwnerEnforced" {
  cd "$FIXTURE_OK"
  terraform init -backend=false -input=false -no-color >/dev/null
  terraform plan -refresh=false -input=false -no-color -out="$PLANFILE" >/dev/null
  terraform show -json "$PLANFILE" >"$PLANJSON"

  jq -e '
    .resource_changes[]
    | select(.address == "module.bucket.aws_s3_bucket_ownership_controls.this")
    | .change.after.rule[0].object_ownership == "BucketOwnerEnforced"
  ' "$PLANJSON"
}

@test "invalid bucket name rejected at validate time" {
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
module "bucket" {
  source      = "$REPO/terraform/modules/secure-bucket"
  name        = "INVALID_UPPERCASE_NAME"
  kms_key_arn = "arn:aws:kms:us-east-1:111122223333:key/00000000-0000-0000-0000-000000000000"
}
EOF
  cd "$workdir"
  terraform init -backend=false -input=false -no-color >/dev/null
  run terraform plan -refresh=false -input=false -no-color
  [ "$status" -ne 0 ]
  [[ "$output" == *"DNS-compatible bucket name"* ]]
  rm -rf "$workdir"
}

@test "non-KMS key ARN rejected at validate time" {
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
module "bucket" {
  source      = "$REPO/terraform/modules/secure-bucket"
  name        = "oxide-bad-kms"
  kms_key_arn = "alias/aws/s3"
}
EOF
  cd "$workdir"
  terraform init -backend=false -input=false -no-color >/dev/null
  run terraform plan -refresh=false -input=false -no-color
  [ "$status" -ne 0 ]
  [[ "$output" == *"fully-qualified KMS key ARN"* ]]
  rm -rf "$workdir"
}
