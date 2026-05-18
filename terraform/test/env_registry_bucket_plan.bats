#!/usr/bin/env bats
#
# Plan-time assertions for terraform/modules/env-registry-bucket. Catches
# regressions in the four invariants that protect the registry surface:
#   1. Bucket stays private (all four block_public_* toggles = true).
#   2. CloudFront uses OAC (origin_access_control_id is set).
#   3. Bucket policy scopes CloudFront read to the specific distribution.
#   4. Bucket policy requires KMS-encrypted writes from the writer role.

setup() {
  REPO="$(git rev-parse --show-toplevel)"
  FIXTURE_OK="$REPO/terraform/test/fixtures/env_registry_bucket_ok"
  PLANFILE="$(mktemp -t oxide-envreg-plan.XXXXXX.bin)"
  PLANJSON="$(mktemp -t oxide-envreg-plan.XXXXXX.json)"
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

@test "plan emits bucket + OAC + distribution + bucket policy" {
  plan
  required=(
    "module.env_registry.module.bucket.aws_s3_bucket.this"
    "module.env_registry.aws_cloudfront_origin_access_control.this"
    "module.env_registry.aws_cloudfront_distribution.this"
    "module.env_registry.aws_s3_bucket_policy.this"
  )
  for addr in "${required[@]}"; do
    found=$(jq -r --arg a "$addr" '[ .resource_changes[]? | select(.address == $a) ] | length' "$PLANJSON")
    if [ "$found" -eq 0 ]; then
      echo "Missing planned resource: $addr" >&2
      return 1
    fi
  done
}

@test "bucket stays private (all four block_public_* toggles = true)" {
  plan
  jq -e '
    .resource_changes[]
    | select(.address == "module.env_registry.module.bucket.aws_s3_bucket_public_access_block.this")
    | .change.after
    | .block_public_acls == true
      and .block_public_policy == true
      and .ignore_public_acls == true
      and .restrict_public_buckets == true
  ' "$PLANJSON"
}

@test "CloudFront origin uses OAC (origin_access_control_id resolves at apply)" {
  plan
  # The OAC ID is computed (after_unknown=true means the field is set to a
  # value resolved at apply time, not left empty). A regression that drops
  # the OAC reference would flip this to false.
  jq -e '
    .resource_changes[]
    | select(.type == "aws_cloudfront_distribution")
    | .change.after_unknown.origin[0].origin_access_control_id == true
  ' "$PLANJSON"
}

@test "viewer protocol policy is redirect-to-https" {
  plan
  jq -e '
    .resource_changes[]
    | select(.type == "aws_cloudfront_distribution")
    | .change.after.default_cache_behavior[0].viewer_protocol_policy == "redirect-to-https"
  ' "$PLANJSON"
}

@test "bucket policy is generated at apply time (depends on computed ARNs)" {
  plan
  # The policy JSON references aws_cloudfront_distribution.this.arn and
  # module.bucket.arn — both computed — so the rendered policy is unknown
  # at plan time. The flag being true proves the policy is wired up;
  # the actual statements are asserted via the configuration shape below.
  jq -e '
    .resource_changes[]
    | select(.type == "aws_s3_bucket_policy")
    | .change.after_unknown.policy == true
  ' "$PLANJSON"
}

@test "policy document statements declare the three SIDs (config-shape check)" {
  plan
  # We can't inspect the rendered JSON (ARNs are computed), but the static
  # data-source configuration tells us which statements exist. This is the
  # belt-and-braces regression catch: dropping the AllowWriterPut SID would
  # silently break the cd-dev push without breaking the plan.
  jq -e '
    [ .configuration.root_module.module_calls.env_registry.module.resources[]
      | select(.type == "aws_iam_policy_document" and .name == "bucket")
      | .expressions.statement[]
      | .sid.constant_value
    ] | sort == ["AllowCloudFrontOacRead", "AllowWriterList", "AllowWriterPut"]
  ' "$PLANJSON"
}

@test "AllowWriterPut statement forces KMS-encrypted writes" {
  plan
  # Inspect the AllowWriterPut statement's condition block at the config
  # level. The constant_value path is set because the variable is a
  # literal string in the module.
  jq -e '
    .configuration.root_module.module_calls.env_registry.module.resources[]
    | select(.type == "aws_iam_policy_document" and .name == "bucket")
    | .expressions.statement[]
    | select(.sid.constant_value == "AllowWriterPut")
    | .condition[0]
    | .test.constant_value == "StringEquals"
      and .variable.constant_value == "s3:x-amz-server-side-encryption"
      and (.values.constant_value | index("aws:kms") != null)
  ' "$PLANJSON"
}

@test "AllowCloudFrontOacRead scopes by aws:SourceArn (computed distribution ARN)" {
  plan
  jq -e '
    .configuration.root_module.module_calls.env_registry.module.resources[]
    | select(.type == "aws_iam_policy_document" and .name == "bucket")
    | .expressions.statement[]
    | select(.sid.constant_value == "AllowCloudFrontOacRead")
    | .condition[0]
    | .test.constant_value == "StringEquals"
      and .variable.constant_value == "AWS:SourceArn"
  ' "$PLANJSON"
}

@test "invalid bucket name (missing oxide-env-registry- prefix) rejected" {
  cd "$REPO/terraform/test/fixtures/env_registry_bucket_bad_name"
  terraform init -backend=false -input=false -no-color >/dev/null
  run terraform plan -refresh=false -input=false -no-color
  [ "$status" -ne 0 ]
  [[ "$output" == *"oxide-env-registry"* ]]
}

@test "aliases without ACM cert rejected at plan time" {
  cd "$REPO/terraform/test/fixtures/env_registry_bucket_bad_aliases"
  terraform init -backend=false -input=false -no-color >/dev/null
  run terraform plan -refresh=false -input=false -no-color
  [ "$status" -ne 0 ]
  [[ "$output" == *"acm_certificate_arn"* ]]
}
