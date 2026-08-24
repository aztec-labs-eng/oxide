#!/usr/bin/env bash
# Provision the out-of-band Terraform state bucket for an AWS account.
# Operators enter through: ./oxide state provision --env <e>
# The bucket is one per AWS account; --env selects the canonical world account and region mapping.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=util/environment.sh
source "$SCRIPT_DIR/util/environment.sh"

die() { echo "ERROR: $*" >&2; exit 1; }

[ -n "${ENV_NAME:-}" ] || die "ENV_NAME is not set — run './oxide state provision --env <e>'."
[ "$#" -eq 0 ] || die "state provision takes no arguments (usage: ./oxide state provision --env <e>)."
command -v aws >/dev/null 2>&1 || die "aws CLI not found on PATH."
ENV_JSON="$(oxide::environment_json "$ENV_NAME")" || die "invalid environment '${ENV_NAME}' in infra/environments.yaml."
ACCOUNT_ID="$(jq -er '.aws.account_id' <<<"$ENV_JSON")"
REGION="$(jq -er '.aws.region' <<<"$ENV_JSON")"
export AWS_REGION="$REGION"

ACTUAL_ACCOUNT="$(aws sts get-caller-identity --query Account --output text 2>/dev/null)" \
  || die "no valid AWS credentials (set AWS_PROFILE / refresh your SSO session)."
[ "$ACTUAL_ACCOUNT" = "$ACCOUNT_ID" ] \
  || die "account guard: credentials are for ${ACTUAL_ACCOUNT}, but infra/environments.yaml puts ${ENV_NAME} in ${ACCOUNT_ID}."

STATE_BUCKET="oxide-infra-tfstate-${ACCOUNT_ID}"
if aws s3api head-bucket --bucket "$STATE_BUCKET" --region "$REGION" >/dev/null 2>&1; then
  echo "state bucket ${STATE_BUCKET}: exists"
else
  echo "state bucket ${STATE_BUCKET}: creating"
  CREATE_ARGS=(--bucket "$STATE_BUCKET" --region "$REGION")
  if [ "$REGION" != "us-east-1" ]; then
    CREATE_ARGS+=(--create-bucket-configuration "LocationConstraint=${REGION}")
  fi
  if aws s3api create-bucket "${CREATE_ARGS[@]}" >/dev/null 2>&1; then
    echo "state bucket ${STATE_BUCKET}: created"
  elif aws s3api head-bucket --bucket "$STATE_BUCKET" --region "$REGION" >/dev/null 2>&1; then
    echo "state bucket ${STATE_BUCKET}: another operator created it"
  else
    die "state bucket ${STATE_BUCKET} creation failed and it still does not exist."
  fi
fi

aws s3api put-public-access-block \
  --bucket "$STATE_BUCKET" \
  --region "$REGION" \
  --public-access-block-configuration \
    'BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true'
aws s3api put-bucket-ownership-controls \
  --bucket "$STATE_BUCKET" \
  --region "$REGION" \
  --ownership-controls 'Rules=[{ObjectOwnership=BucketOwnerEnforced}]'
aws s3api put-bucket-versioning \
  --bucket "$STATE_BUCKET" \
  --region "$REGION" \
  --versioning-configuration 'Status=Enabled'
aws s3api put-bucket-encryption \
  --bucket "$STATE_BUCKET" \
  --region "$REGION" \
  --server-side-encryption-configuration \
    '{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"AES256"}}]}'

cat <<EOF

Terraform remote state is ready for '${ENV_NAME}':
  s3://${STATE_BUCKET}/

This bucket is shared by environments mapped to AWS account ${ACCOUNT_ID}; it is not deployment-owned
and this command has no destroy action.
EOF
