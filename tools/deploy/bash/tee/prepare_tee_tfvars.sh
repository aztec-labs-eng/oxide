#!/usr/bin/env bash
# Turn one pinned TEE release receipt into the variables that vary by release.
set -euo pipefail

usage() {
  echo 'usage: prepare_tee_tfvars.sh platform|services|releases RECEIPT_REFERENCE_JSON_OR_FILE OUT_DIR [registrar-count: 0|1]' >&2
  exit 2
}

[[ $# -ge 3 && $# -le 4 ]] || usage
stage=$1
reference=$2
output_dir=$3
registrar_count=${4:-0}

[[ $stage == platform || $stage == services || $stage == releases ]] || usage
[[ $registrar_count == 0 || $registrar_count == 1 ]] || usage
[[ $stage == services || $registrar_count == 0 ]] || usage

mkdir -p "$output_dir"
output_dir=$(cd "$output_dir" && pwd -P)
umask 077

if [[ -f $reference ]]; then reference=$(cat "$reference"); fi
jq -e '
  (.bucket | type == "string" and length > 0) and
  (.key | type == "string" and length > 0) and
  (.versionId | type == "string" and length > 0 and . != "null") and
  (.sha256 | test("^[a-f0-9]{64}$"))
' <<< "$reference" >/dev/null || { echo 'Expected a pinned TEE release receipt reference' >&2; exit 1; }

caller_account=$(aws sts get-caller-identity --query Account --output text)
[[ $caller_account == 537528034684 ]] || {
  echo "TEE dev deployment requires AWS account 537528034684, got $caller_account" >&2
  exit 1
}

name=$stage
if [[ $stage == services ]]; then name="services-$registrar_count"; fi
vars="$output_dir/$name.tfvars.json"
identity="$output_dir/$name.identity"
receipt="$output_dir/$name.release-receipt.json"

aws s3api get-object \
  --bucket "$(jq -r .bucket <<< "$reference")" \
  --key "$(jq -r .key <<< "$reference")" \
  --version-id "$(jq -r .versionId <<< "$reference")" \
  "$receipt" >/dev/null
receipt_sha=$(shasum -a 256 "$receipt" | cut -d ' ' -f 1)
[[ $receipt_sha == "$(jq -r .sha256 <<< "$reference")" ]] || {
  echo 'Release receipt bytes differ from the pinned SHA256' >&2
  exit 1
}

jq -e '
  .schemaVersion == 3 and .environment == "dev" and
  (.fleetId | test("^flt-[a-z0-9-]{1,12}$")) and
  (.enclaveId | startswith("enc-")) and
  (.enclave.manifest.sha256 | test("^[a-f0-9]{64}$")) and
  (.enclave.manifest.versionId | type == "string" and length > 0 and . != "null") and
  (.lock.s3.sha256 | test("^[a-f0-9]{64}$")) and
  (.lock.s3.versionId | type == "string" and length > 0 and . != "null") and
  (.images.registrar.image | test("@sha256:[a-f0-9]{64}$")) and
  (.images.router.image | test("@sha256:[a-f0-9]{64}$")) and
  (.portalDeployment.blockNumber | test("^[1-9][0-9]*$")) and
  ((.portalDeployment.codeHash | ascii_downcase) ==
    (.approvalSimulation.portalCodeHash | ascii_downcase)) and
  (.l2Artifact.sha256 | test("^[a-f0-9]{64}$")) and
  (.l2Artifact.versionId | type == "string" and length > 0 and . != "null") and
  (.l2Artifact.key == ("artifacts/l2-token/" + .l2Artifact.sha256 + "/OxideToken.json"))
' "$receipt" >/dev/null || { echo 'Release receipt lacks a dev fleet identity or required pins' >&2; exit 1; }

case $stage in
  platform)
    jq '{fleet_id: .fleetId}' "$receipt" > "$vars"
    ;;
  services)
    jq --argjson count "$registrar_count" '{
      fleet_id: .fleetId,
      router_image: .images.router.image,
      registrar_image: .images.registrar.image,
      router_version: .sourceCommit,
      registrar_version: .sourceCommit,
      registrar_desired_count: $count,
      releases: [{
        id: .enclaveId,
        asg_name: ("oxide-tee-" + .fleetId + "-" + .enclaveId),
        manifest: {
          bucket: .enclave.manifest.bucket,
          key: .enclave.manifest.key,
          version_id: .enclave.manifest.versionId,
          sha256: .enclave.manifest.sha256
        },
        portal_deployment_block: .portalDeployment.blockNumber,
        portal_code_hash: .approvalSimulation.portalCodeHash,
        l2_artifact: {
          bucket: .l2Artifact.bucket,
          key: .l2Artifact.key,
          version_id: .l2Artifact.versionId,
          sha256: .l2Artifact.sha256
        }
      }]
    }' "$receipt" > "$vars"
    ;;
  releases)
    jq '{fleet_id: .fleetId, lock_refs: {(.enclaveId): .lock.s3}}' "$receipt" > "$vars"
    ;;
esac

printf '%s\n' "$(jq -r .fleetId "$receipt")" "$receipt_sha" > "$identity"
echo "Prepared $vars"
