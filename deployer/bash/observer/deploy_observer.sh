#!/usr/bin/env bash
# Deploys the L1 observer of one environment from infra/observer. See infra/observer/README.md.
set -euo pipefail

cd "$(dirname "$0")/../../.."
die() { echo "ERROR: $*" >&2; exit 1; }
[[ $# -eq 0 ]] || die 'usage: deploy_observer.sh'
: "${TARGET_ENVIRONMENT:?TARGET_ENVIRONMENT is required}"
: "${MAJOR_VERSION:?MAJOR_VERSION is required}"
: "${L1_OBSERVER_ECR_REPOSITORY:?L1_OBSERVER_ECR_REPOSITORY is required}"
: "${OBSERVER_STATE_BUCKET:?OBSERVER_STATE_BUCKET is required}"
[[ $TARGET_ENVIRONMENT =~ ^[a-z][a-z0-9-]*$ ]] || die "Invalid environment: ${TARGET_ENVIRONMENT}"
[[ $MAJOR_VERSION =~ ^(0|[1-9][0-9]*)$ ]] || die "Invalid major version: ${MAJOR_VERSION}"

for t in aws docker jq terraform; do
  command -v "$t" >/dev/null 2>&1 || die "${t} not found on PATH."
done

profile="environments/profiles/${TARGET_ENVIRONMENT}.json"
[ -f "$profile" ] || die "No profile for ${TARGET_ENVIRONMENT}."
account="$(jq -er .accountId "$profile")"
region="$(jq -er .region "$profile")"
ssm_root="$(jq -er .ssmRoot "$profile")"
manifest_url="https://$(jq -er .domain "$profile")/v${MAJOR_VERSION}/${TARGET_ENVIRONMENT}/releases.json"

export AWS_REGION="$region" AWS_DEFAULT_REGION="$region" AWS_PAGER=""
caller="$(aws sts get-caller-identity --query Account --output text)"
[ "$caller" = "$account" ] || die "The AWS credentials select account ${caller}, not ${account}."

function_name="$(aws ssm get-parameter --name "${ssm_root}/${TARGET_ENVIRONMENT}/shared/l1-observer/function-name" \
  --query Parameter.Value --output text)"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

commit="$(git rev-parse HEAD)"
tag="git-${commit}"
repository_name="${L1_OBSERVER_ECR_REPOSITORY#*/}"
if digest="$(aws ecr describe-images --repository-name "$repository_name" --image-ids "imageTag=${tag}" \
  --query 'imageDetails[0].imageDigest' --output text 2>"${work}/ecr-error")"; then
  echo "Image tag ${tag} exists; using it." >&2
else
  grep -q '(ImageNotFoundException)' "${work}/ecr-error" || { cat "${work}/ecr-error" >&2; die "Cannot read ${repository_name}."; }
  corepack yarn deploy generate_l1_abis
  # shellcheck source=deployer/bash/shared/image_build_cache.sh
  source deployer/bash/shared/image_build_cache.sh
  image_build_cache_args l1-observer
  docker buildx build --platform linux/amd64 --provenance=false --sbom=false --push \
    "${IMAGE_BUILD_CACHE_FROM_ARGS[@]}" "${IMAGE_BUILD_CACHE_TO_ARGS[@]}" \
    --file yarn-project/l1-observer/Dockerfile --metadata-file "${work}/image-metadata.json" \
    --tag "${L1_OBSERVER_ECR_REPOSITORY}:${tag}" .
  digest="$(jq -er '."containerimage.digest"' "${work}/image-metadata.json")"
fi
[[ $digest =~ ^sha256:[0-9a-f]{64}$ ]] || die "Invalid image digest: ${digest}"
image="${L1_OBSERVER_ECR_REPOSITORY}@${digest}"

adopt=true
if ! aws lambda get-function --function-name "$function_name" >/dev/null 2>"${work}/lambda-error"; then
  grep -q '(ResourceNotFoundException)' "${work}/lambda-error" || { cat "${work}/lambda-error" >&2; die "Cannot read ${function_name}."; }
  adopt=false
fi

cp infra/observer/*.tf "$work/"
tf() { terraform -chdir="$work" "$@"; }
tf init -input=false -reconfigure \
  -backend-config="bucket=${OBSERVER_STATE_BUCKET}" \
  -backend-config="key=oxide/${TARGET_ENVIRONMENT}/observer/terraform.tfstate" \
  -backend-config="region=${region}" >&2

status=0
tf plan -input=false -lock-timeout=5m -detailed-exitcode -out="${work}/observer.tfplan" \
  -var "account_id=${account}" -var "deployment_env=${TARGET_ENVIRONMENT}" -var "ssm_root=${ssm_root}" \
  -var "manifest_url=${manifest_url}" -var "image=${image}" -var "adopt_existing=${adopt}" \
  || status=$?
case "$status" in
  0) echo "The observer of ${TARGET_ENVIRONMENT} runs ${image}. No changes."; exit 0 ;;
  2) ;;
  *) die 'terraform plan failed.' ;;
esac

tf apply -input=false -lock-timeout=5m "${work}/observer.tfplan"
