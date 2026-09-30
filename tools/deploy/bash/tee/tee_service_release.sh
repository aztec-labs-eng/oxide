#!/usr/bin/env bash
# Build selected ECS images and publish each record after its ECR digest exists.
set -euo pipefail

cd "$(dirname "$0")/../../../.."
[[ $# == 1 && ( $1 == registrar || $1 == router || $1 == both ) ]] || {
  echo 'usage: tee_service_release.sh registrar|router|both' >&2
  exit 2
}
: "${ENCLAVE_RELEASE_BUCKET:?ENCLAVE_RELEASE_BUCKET is required}"
source_commit=$(git rev-parse HEAD)
[[ -z ${GITHUB_SHA:-} || $GITHUB_SHA == "$source_commit" ]] || {
  echo 'Checkout differs from workflow commit' >&2; exit 2;
}

output_dir=dist/tee-services
mkdir -p "$output_dir"
services=("$1")
if [[ $1 == both ]]; then services=(registrar router); fi
for service in "${services[@]}"; do
  repository_var="TEE_${service^^}_ECR_REPOSITORY"
  repository=${!repository_var:-}
  [[ -n $repository ]] || { echo "$repository_var is required" >&2; exit 2; }
  rm -f -- "$output_dir/$service-build.json" "$output_dir/$service-image.json" "$output_dir/$service-ref.json"
  corepack yarn deploy build_tee_service_image "$service" "$output_dir/$service-build.json"
  corepack yarn deploy publish_tee_service_image \
    "$output_dir/$service-build.json" "$repository" "$source_commit" \
    > "$output_dir/$service-image.json"
  corepack yarn deploy publish_service_record \
    "$output_dir/$service-image.json" "$ENCLAVE_RELEASE_BUCKET" \
    > "$output_dir/$service-ref.json"
  if [[ -n ${GITHUB_STEP_SUMMARY:-} ]]; then
    {
      printf '### %s image record\n' "$service"
      echo '```json'
      cat "$output_dir/$service-ref.json"
      echo '```'
    } >> "$GITHUB_STEP_SUMMARY"
  fi
done
