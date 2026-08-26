#!/usr/bin/env bash
# Publish the account-level remote-builder AMI. This is deliberately outside every environment
# bootstrap/destroy tree: it updates a regional substrate pipeline, retains prior AMIs, and advances
# the shared SSM pointer only after Image Builder validation succeeds.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../../.." && pwd)"
# shellcheck source=../../util/environment.sh
source "${REPO_ROOT}/deploy/util/environment.sh"

die() { echo "ERROR: $*" >&2; exit 1; }

[ -n "${ENV_NAME:-}" ] || die "ENV_NAME is unset; run through 'oxide builder publish-ami --env <e>'."
AUTO_YES=false
KIND=remote-builder
while [ "$#" -gt 0 ]; do
  case "$1" in
    --yes) AUTO_YES=true ;;
    --kind)
      [ "$#" -ge 2 ] || die "--kind requires remote-builder or tee-host."
      KIND="$2"
      shift
      ;;
    *) die "unknown argument '$1' (usage: oxide builder publish-ami --env <e> [--yes])." ;;
  esac
  shift
done
case "$KIND" in remote-builder | tee-host) ;; *) die "unsupported AMI kind '${KIND}'." ;; esac

for tool in aws jq terraform; do
  command -v "$tool" >/dev/null 2>&1 || die "$tool not found on PATH."
done

ENV_JSON="$(oxide::environment_json "$ENV_NAME")" || die "invalid environment '${ENV_NAME}'."
ACCOUNT_ID="$(jq -er '.aws.account_id' <<<"$ENV_JSON")"
REGION="$(jq -er '.aws.region' <<<"$ENV_JSON")"
export AWS_REGION="$REGION" AWS_DEFAULT_REGION="$REGION" AWS_PAGER="" TF_IN_AUTOMATION=1

ACTUAL_ACCOUNT="$(aws sts get-caller-identity --query Account --output text 2>/dev/null)" \
  || die "no valid AWS credentials."
[ "$ACTUAL_ACCOUNT" = "$ACCOUNT_ID" ] \
  || die "account guard: credentials are for ${ACTUAL_ACCOUNT}; ${ENV_NAME} maps to ${ACCOUNT_ID}."

ROOT="${REPO_ROOT}/infra/substrate/${KIND}"
STATE_BUCKET="oxide-infra-tfstate-${ACCOUNT_ID}"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/oxide-${KIND}-ami.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
PLAN="$WORK/tfplan"

aws s3api head-bucket --bucket "$STATE_BUCKET" >/dev/null 2>&1 \
  || die "state bucket ${STATE_BUCKET} is unavailable; run 'oxide state provision --env ${ENV_NAME}'."

(
  cd "$ROOT"
  terraform init -input=false -reconfigure \
    -backend-config="bucket=${STATE_BUCKET}" \
    -backend-config="key=oxide-substrate/${KIND}.tfstate" \
    -backend-config="region=${REGION}" \
    -backend-config="encrypt=true" \
    -backend-config="use_lockfile=true" >/dev/null
  terraform plan -input=false -var="account_id=${ACCOUNT_ID}" -var="region=${REGION}" -out="$PLAN"
)

if [ "$AUTO_YES" != true ]; then
  read -r -p "Publish a ${KIND} AMI in ${ACCOUNT_ID}/${REGION}? Type 'publish ${KIND}': " reply
  [ "$reply" = "publish ${KIND}" ] || die "aborted."
fi

(
  cd "$ROOT"
  terraform apply -input=false -auto-approve "$PLAN"
)

PIPELINE_ARN="$(terraform -chdir="$ROOT" output -raw pipeline_arn)"
BUILD_ARN="$(aws imagebuilder start-image-pipeline-execution \
  --image-pipeline-arn "$PIPELINE_ARN" --query imageBuildVersionArn --output text)"
echo "Image Builder execution: ${BUILD_ARN}"

STATUS=BUILDING
for _ in $(seq 1 240); do
  STATUS="$(aws imagebuilder get-image --image-build-version-arn "$BUILD_ARN" \
    --query image.state.status --output text 2>/dev/null || echo BUILDING)"
  case "$STATUS" in
    AVAILABLE) break ;;
    CANCELLED | FAILED | DELETED | DEPRECATED | DISABLED)
      REASON="$(aws imagebuilder get-image --image-build-version-arn "$BUILD_ARN" \
        --query image.state.reason --output text 2>/dev/null || true)"
      die "Image Builder finished ${STATUS}: ${REASON}."
      ;;
  esac
  sleep 30
done
[ "$STATUS" = AVAILABLE ] || die "Image Builder did not finish within 120 minutes (last status ${STATUS})."

AMI_ID="$(aws imagebuilder get-image --image-build-version-arn "$BUILD_ARN" \
  --query "image.outputResources.amis[?region=='${REGION}'].image | [0]" --output text)"
[[ "$AMI_ID" =~ ^ami-[0-9a-f]+$ ]] || die "Image Builder returned invalid AMI '${AMI_ID}'."
AMI_STATE="$(aws ec2 describe-images --image-ids "$AMI_ID" --query 'Images[0].State' --output text)"
[ "$AMI_STATE" = available ] || die "AMI ${AMI_ID} is ${AMI_STATE}, not available."

PARAM="/oxide/substrate/${KIND}/ami-id"
PROVENANCE_PARAM="/oxide/substrate/${KIND}/image-build-arn"
aws ssm put-parameter --name "$PARAM" --type String --overwrite --value "$AMI_ID" \
  --description "Approved regional Oxide ${KIND} AMI; published outside environment lifecycle." >/dev/null
aws ssm put-parameter --name "$PROVENANCE_PARAM" --type String --overwrite --value "$BUILD_ARN" \
  --description "EC2 Image Builder provenance for the currently approved Oxide ${KIND} AMI." >/dev/null
aws ssm add-tags-to-resource --resource-type Parameter --resource-id "$PARAM" \
  --tags Key=oxide:scope,Value=account-substrate Key=oxide:managed-by,Value=publisher >/dev/null
aws ssm add-tags-to-resource --resource-type Parameter --resource-id "$PROVENANCE_PARAM" \
  --tags Key=oxide:scope,Value=account-substrate Key=oxide:managed-by,Value=publisher >/dev/null

echo "Published ${AMI_ID} to ${PARAM}."
echo "Prior AMIs remain available for rollback; environment destroy cannot deregister them."
