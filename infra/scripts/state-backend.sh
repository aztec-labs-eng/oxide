#!/usr/bin/env bash
#
# Create this account's Terraform state backend if it is not there yet: the KMS key that encrypts
# state, and the versioned S3 bucket that holds it. Idempotent — every step is a create-if-absent,
# so re-running is a no-op and it is safe to call before every apply.
#
# Why this is shell and not Terraform
# -----------------------------------
# The backend used to be a resource inside `bootstrap`, which meant the root managed the bucket its
# own state lived in. That bought two problems:
#
#   * bring-up needed a local-state apply followed by `init -migrate-state`, so between the two the
#     only copy of an account's state was a file on somebody's laptop;
#   * teardown was impossible. `secure-bucket` pins `prevent_destroy`, so `terraform destroy` on
#     bootstrap did not "leave the bucket standing" — it failed the plan outright. An environment
#     meant to be rebuilt on a loop could not be taken down at all.
#
# Owning the backend here inverts both: `bootstrap` always inits against S3 because the bucket is
# always already there, and `terraform destroy` runs to completion because it no longer manages the
# thing it is writing to. Bring-up and teardown become mirror images, which is the point.
#
# The cost, stated plainly: these resources no longer appear in a plan or in checkov. The settings
# below are secure-bucket's, kept deliberately identical — versioning, SSE with the CMK, bucket keys,
# all four public-access blocks, BucketOwnerEnforced — and `verify` re-asserts every one of them on
# each run, so drift here fails loudly instead of silently.
#
# Deleting the backend is deliberately NOT automated. `prevent_destroy` used to be the guard; the
# guard now is that nothing here removes anything. Emptying a versioned state bucket by hand is the
# last step of tearing an account down, and it should stay a decision rather than a flag.
#
# Usage:
#   DEPLOYMENT_ENV_NAME=sandbox infra/scripts/state-backend.sh            # create if absent, then verify
#   DEPLOYMENT_ENV_NAME=sandbox infra/scripts/state-backend.sh --verify   # verify only, create nothing

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INFRA_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
ENVS_JSON="$INFRA_DIR/envs.json"

DEPLOYMENT_ENV_NAME="${DEPLOYMENT_ENV_NAME:-dev}"
VERIFY_ONLY=false
[ "${1:-}" = "--verify" ] && VERIFY_ONLY=true

die() { echo "ERROR: $*" >&2; exit 1; }
say() { echo "$*" >&2; }

command -v aws >/dev/null 2>&1 || die "aws CLI not found on PATH."
command -v jq  >/dev/null 2>&1 || die "jq not found on PATH."

ACCOUNT_ID="$(jq -re --arg e "$DEPLOYMENT_ENV_NAME" '.[$e].account_id' "$ENVS_JSON")" \
  || die "no entry for '${DEPLOYMENT_ENV_NAME}' in infra/envs.json."
REGION="$(jq -re --arg e "$DEPLOYMENT_ENV_NAME" '.[$e].region' "$ENVS_JSON")"
export AWS_REGION="$REGION" AWS_DEFAULT_REGION="$REGION"

case "$ACCOUNT_ID" in
  *REPLACE_WITH*) die "account_id for '${DEPLOYMENT_ENV_NAME}' is still a placeholder in infra/envs.json." ;;
esac

ACTUAL_ACCOUNT="$(aws sts get-caller-identity --query Account --output text 2>/dev/null)" \
  || die "no valid AWS credentials (set AWS_PROFILE / refresh your SSO session)."
[ "$ACTUAL_ACCOUNT" = "$ACCOUNT_ID" ] \
  || die "account guard: credentials are for ${ACTUAL_ACCOUNT}, but envs.json puts '${DEPLOYMENT_ENV_NAME}' in ${ACCOUNT_ID}."

BUCKET="oxide-infra-tfstate-${ACCOUNT_ID}"
KMS_ALIAS="alias/oxide-infra-tfstate"

say "State backend for '${DEPLOYMENT_ENV_NAME}' in ${ACCOUNT_ID} (${REGION}):"

# ---------- KMS key ----------
#
# Only the root principal, matching what the Terraform key policy granted. `kms:*` to `:root` is the
# AWS-documented idiom that makes IAM-based delegation work at all; the trust boundary is the
# account, not the statement.

KEY_POLICY='{
  "Version": "2012-10-17",
  "Statement": [{
    "Sid": "RootAdmin",
    "Effect": "Allow",
    "Principal": { "AWS": "arn:aws:iam::'"${ACCOUNT_ID}"':root" },
    "Action": "kms:*",
    "Resource": "*"
  }]
}'

if aws kms describe-key --key-id "$KMS_ALIAS" >/dev/null 2>&1; then
  say "  kms  ${KMS_ALIAS}: exists"
elif [ "$VERIFY_ONLY" = true ]; then
  die "${KMS_ALIAS} does not exist (--verify creates nothing)."
else
  KEY_ID="$(aws kms create-key \
    --description "Encrypts oxide-infra Terraform state." \
    --policy "$KEY_POLICY" \
    --query KeyMetadata.KeyId --output text)"
  aws kms enable-key-rotation --key-id "$KEY_ID"
  aws kms create-alias --alias-name "$KMS_ALIAS" --target-key-id "$KEY_ID"
  say "  kms  ${KMS_ALIAS}: created (${KEY_ID}, rotation enabled)"
fi
KMS_ARN="$(aws kms describe-key --key-id "$KMS_ALIAS" --query KeyMetadata.Arn --output text)"

# ---------- S3 bucket ----------

if aws s3api head-bucket --bucket "$BUCKET" >/dev/null 2>&1; then
  say "  s3   ${BUCKET}: exists"
elif [ "$VERIFY_ONLY" = true ]; then
  die "${BUCKET} does not exist (--verify creates nothing)."
else
  # us-east-1 is the one region where CreateBucket rejects a LocationConstraint.
  if [ "$REGION" = "us-east-1" ]; then
    aws s3api create-bucket --bucket "$BUCKET" >/dev/null
  else
    aws s3api create-bucket --bucket "$BUCKET" \
      --create-bucket-configuration "LocationConstraint=${REGION}" >/dev/null
  fi
  say "  s3   ${BUCKET}: created"
fi

# Applied every run, not only at creation: these are what make the bucket safe to hold state, and
# re-asserting them is how drift gets corrected rather than discovered. All are idempotent PUTs.
if [ "$VERIFY_ONLY" = false ]; then
  aws s3api put-bucket-versioning --bucket "$BUCKET" \
    --versioning-configuration Status=Enabled
  aws s3api put-bucket-encryption --bucket "$BUCKET" \
    --server-side-encryption-configuration "$(jq -nc --arg k "$KMS_ARN" '{
      Rules: [{
        ApplyServerSideEncryptionByDefault: { SSEAlgorithm: "aws:kms", KMSMasterKeyID: $k },
        BucketKeyEnabled: true
      }]
    }')"
  aws s3api put-public-access-block --bucket "$BUCKET" \
    --public-access-block-configuration \
      BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
  aws s3api put-bucket-ownership-controls --bucket "$BUCKET" \
    --ownership-controls 'Rules=[{ObjectOwnership=BucketOwnerEnforced}]'
fi

# ---------- Verify ----------
#
# Assert rather than assume. A state bucket that quietly lost versioning or encryption is exactly
# the failure nobody notices until they need a previous version of state.

fail=0
check() {
  local what="$1" want="$2" got="$3"
  if [ "$got" = "$want" ]; then
    say "  ok   ${what}: ${got}"
  else
    say "  BAD  ${what}: expected '${want}', got '${got}'"
    fail=1
  fi
}

check "versioning" "Enabled" \
  "$(aws s3api get-bucket-versioning --bucket "$BUCKET" --query 'Status' --output text 2>/dev/null)"
check "encryption" "aws:kms" \
  "$(aws s3api get-bucket-encryption --bucket "$BUCKET" \
      --query 'ServerSideEncryptionConfiguration.Rules[0].ApplyServerSideEncryptionByDefault.SSEAlgorithm' \
      --output text 2>/dev/null)"
check "bucket key" "True" \
  "$(aws s3api get-bucket-encryption --bucket "$BUCKET" \
      --query 'ServerSideEncryptionConfiguration.Rules[0].BucketKeyEnabled' --output text 2>/dev/null)"
check "public access block" "True True True True" \
  "$(aws s3api get-public-access-block --bucket "$BUCKET" \
      --query 'PublicAccessBlockConfiguration.[BlockPublicAcls,IgnorePublicAcls,BlockPublicPolicy,RestrictPublicBuckets]' \
      --output text 2>/dev/null | tr '\t' ' ')"
check "object ownership" "BucketOwnerEnforced" \
  "$(aws s3api get-bucket-ownership-controls --bucket "$BUCKET" \
      --query 'OwnershipControls.Rules[0].ObjectOwnership' --output text 2>/dev/null)"
check "key rotation" "True" \
  "$(aws kms get-key-rotation-status --key-id "$KMS_ALIAS" --query 'KeyRotationEnabled' --output text 2>/dev/null)"

[ "$fail" -eq 0 ] || die "state backend is misconfigured (see BAD lines above)."

say "  backend ready: s3://${BUCKET} encrypted with ${KMS_ALIAS}"
