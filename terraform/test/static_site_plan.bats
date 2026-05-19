#!/usr/bin/env bats
#
# Plan-time assertions for terraform/modules/static-site. Same invariants
# as env-registry-bucket (private S3, OAC, KMS-encrypted writer) plus the
# SPA-specific behavior (403/404 fallback to /index.html with 200) and
# the optional custom-domain path.

setup() {
  REPO="$(git rev-parse --show-toplevel)"
  FIXTURE_OK="$REPO/terraform/test/fixtures/static_site_ok"
  FIXTURE_ALIASES="$REPO/terraform/test/fixtures/static_site_with_aliases"
  FIXTURE_BAD="$REPO/terraform/test/fixtures/static_site_bad_aliases"
  PLANFILE="$(mktemp -t oxide-static-site-plan.XXXXXX.bin)"
  PLANJSON="$(mktemp -t oxide-static-site-plan.XXXXXX.json)"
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

plan_aliases() {
  cd "$FIXTURE_ALIASES"
  terraform init -backend=false -input=false -no-color >/dev/null
  terraform plan -refresh=false -input=false -no-color -out="$PLANFILE" >/dev/null
  terraform show -json "$PLANFILE" >"$PLANJSON"
}

@test "ok fixture: plan emits bucket + OAC + distribution + bucket policy" {
  plan_ok
  required=(
    "module.site.module.bucket.aws_s3_bucket.this"
    "module.site.aws_cloudfront_origin_access_control.this"
    "module.site.aws_cloudfront_distribution.this"
    "module.site.aws_s3_bucket_policy.this"
  )
  for addr in "${required[@]}"; do
    found=$(jq -r --arg a "$addr" '[ .resource_changes[]? | select(.address == $a) ] | length' "$PLANJSON")
    if [ "$found" -eq 0 ]; then
      echo "Missing planned resource: $addr" >&2
      return 1
    fi
  done
}

@test "ok fixture: bucket stays private (all four block_public_* toggles = true)" {
  plan_ok
  jq -e '
    .resource_changes[]
    | select(.address == "module.site.module.bucket.aws_s3_bucket_public_access_block.this")
    | .change.after
    | .block_public_acls == true
      and .block_public_policy == true
      and .ignore_public_acls == true
      and .restrict_public_buckets == true
  ' "$PLANJSON"
}

@test "ok fixture: default root object is index.html" {
  plan_ok
  jq -e '
    .resource_changes[]
    | select(.type == "aws_cloudfront_distribution")
    | .change.after.default_root_object == "index.html"
  ' "$PLANJSON"
}

@test "ok fixture: SPA fallback rewrites 403 + 404 to 200 + /index.html" {
  plan_ok
  errors_json=$(jq -r '
    .resource_changes[]
    | select(.type == "aws_cloudfront_distribution")
    | .change.after.custom_error_response
  ' "$PLANJSON")
  # Two entries (403 + 404), each mapping to 200 + /index.html.
  echo "$errors_json" | jq -e '
    length == 2
    and (map(.response_code) | sort) == [200, 200]
    and (map(.response_page_path) | sort | unique) == ["/index.html"]
    and (map(.error_code) | sort) == [403, 404]
  '
}

@test "ok fixture: uses default CloudFront cert + TLSv1 (no custom domain)" {
  plan_ok
  jq -e '
    .resource_changes[]
    | select(.type == "aws_cloudfront_distribution")
    | .change.after.viewer_certificate[0]
    | .cloudfront_default_certificate == true
      and .minimum_protocol_version == "TLSv1"
  ' "$PLANJSON"
}

@test "aliases fixture: ACM cert path bumps minimum protocol to TLSv1.2_2021" {
  plan_aliases
  jq -e '
    .resource_changes[]
    | select(.type == "aws_cloudfront_distribution")
    | .change.after.viewer_certificate[0]
    | .cloudfront_default_certificate == false
      and .ssl_support_method == "sni-only"
      and .minimum_protocol_version == "TLSv1.2_2021"
  ' "$PLANJSON"
}

@test "aliases fixture: spa_fallback=false produces no custom_error_response" {
  plan_aliases
  count=$(jq -r '
    .resource_changes[]
    | select(.type == "aws_cloudfront_distribution")
    | .change.after.custom_error_response
    | length
  ' "$PLANJSON")
  [ "$count" -eq 0 ]
}

@test "AllowWriterDelete statement allows DeleteObject (sync-with-delete needs it)" {
  # Split out from AllowWriterPut because AWS rejects the SSE condition on a
  # DeleteObject action — the request doesn't carry the SSE header.
  plan_ok
  jq -e '
    .configuration.root_module.module_calls.site.module.resources[]
    | select(.type == "aws_iam_policy_document" and .name == "bucket")
    | .expressions.statement[]
    | select(.sid.constant_value == "AllowWriterDelete")
    | .actions.constant_value
    | index("s3:DeleteObject") != null
  ' "$PLANJSON"
}

@test "AllowWriterPut forces KMS-encrypted writes" {
  plan_ok
  jq -e '
    .configuration.root_module.module_calls.site.module.resources[]
    | select(.type == "aws_iam_policy_document" and .name == "bucket")
    | .expressions.statement[]
    | select(.sid.constant_value == "AllowWriterPut")
    | .condition[0]
    | .test.constant_value == "StringEquals"
      and .variable.constant_value == "s3:x-amz-server-side-encryption"
      and (.values.constant_value | index("aws:kms") != null)
  ' "$PLANJSON"
}

@test "AllowCloudFrontOacRead scopes by aws:SourceArn" {
  plan_ok
  jq -e '
    .configuration.root_module.module_calls.site.module.resources[]
    | select(.type == "aws_iam_policy_document" and .name == "bucket")
    | .expressions.statement[]
    | select(.sid.constant_value == "AllowCloudFrontOacRead")
    | .condition[0]
    | .test.constant_value == "StringEquals"
      and .variable.constant_value == "AWS:SourceArn"
  ' "$PLANJSON"
}

@test "aliases without ACM cert rejected at plan time" {
  cd "$FIXTURE_BAD"
  terraform init -backend=false -input=false -no-color >/dev/null
  run terraform plan -refresh=false -input=false -no-color
  [ "$status" -ne 0 ]
  [[ "$output" == *"acm_certificate_arn"* ]]
}
