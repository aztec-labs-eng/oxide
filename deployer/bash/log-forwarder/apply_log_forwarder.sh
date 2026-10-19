#!/usr/bin/env bash
# Applies the log forwarder of one environment from infra/log-forwarder. See infra/log-forwarder/README.md.
set -euo pipefail

cd "$(dirname "$0")/../../.."
die() { echo "ERROR: $*" >&2; exit 1; }
[[ $# -eq 0 ]] || die 'usage: apply_log_forwarder.sh'
: "${TARGET_ENVIRONMENT:?TARGET_ENVIRONMENT is required}"
[[ $TARGET_ENVIRONMENT =~ ^[a-z][a-z0-9-]*$ ]] || die "Invalid environment: ${TARGET_ENVIRONMENT}"

for t in aws jq terraform; do
  command -v "$t" >/dev/null 2>&1 || die "${t} not found on PATH."
done

profile="environments/profiles/${TARGET_ENVIRONMENT}.json"
[ -f "$profile" ] || die "No profile for ${TARGET_ENVIRONMENT}."
account="$(jq -er .accountId "$profile")"
region="$(jq -er .region "$profile")"
state_bucket="$(jq -er .rootStateBucket "$profile")"

export AWS_REGION="$region" AWS_DEFAULT_REGION="$region" AWS_PAGER=""
caller="$(aws sts get-caller-identity --query Account --output text)"
[ "$caller" = "$account" ] || die "The AWS credentials select account ${caller}, not ${account}."

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

project=infra/log-forwarder
tf() { terraform -chdir="$project" "$@"; }
tf init -input=false -reconfigure \
  -backend-config="bucket=${state_bucket}" \
  -backend-config="key=oxide/${TARGET_ENVIRONMENT}/log-forwarder/terraform.tfstate" \
  -backend-config="region=${region}" >&2

status=0
tf plan -input=false -lock-timeout=5m -detailed-exitcode -out="${work}/log-forwarder.tfplan" \
  -var "environment=${TARGET_ENVIRONMENT}" || status=$?
case "$status" in
  0) echo "The log forwarder of ${TARGET_ENVIRONMENT} has no changes."; exit 0 ;;
  2) ;;
  *) die 'terraform plan failed.' ;;
esac

tf apply -input=false -lock-timeout=5m "${work}/log-forwarder.tfplan"
