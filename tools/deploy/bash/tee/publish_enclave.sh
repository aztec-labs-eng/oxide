#!/usr/bin/env bash
# Publish the first of two matching builds. The manifest is written last.
set -euo pipefail

cd "$(dirname "$0")/../../../.."
first=${1:?usage: publish_enclave.sh FIRST_DIR SECOND_DIR BUCKET [RECEIPT_FILE]}
second=${2:?usage: publish_enclave.sh FIRST_DIR SECOND_DIR BUCKET [RECEIPT_FILE]}
bucket=${3:?usage: publish_enclave.sh FIRST_DIR SECOND_DIR BUCKET [RECEIPT_FILE]}
receipt_file=${4:-}
[[ $# -le 4 ]] || { echo 'too many arguments' >&2; exit 2; }
region=${AWS_REGION:-eu-west-2}

for file in source.commit context.json builder.json image.id measurements.json; do
  cmp "$first/$file" "$second/$file"
done
[[ -z $(git status --porcelain --untracked-files=all) ]] || {
  echo 'source tree must be clean and committed' >&2
  exit 1
}

eif="$first/oxide.eif"
[[ $(stat -c %s "$eif") -le 5000000000 ]] || {
  echo 'EIF exceeds the 5 GB S3 PutObject limit' >&2
  exit 1
}
eif_sha256=$(sha256sum "$eif" | cut -d' ' -f1)
source_commit=$(cat "$first/source.commit")
[[ $source_commit == "$(git rev-parse HEAD)" ]] || {
  echo 'EIF build source commit differs from publication checkout' >&2
  exit 1
}
key_root="artifacts/enclave/$source_commit/$eif_sha256"
eif_key="$key_root/oxide.eif"
manifest_key="$key_root/release.json"

jq -n -S \
  --arg sourceCommit "$source_commit" --arg dockerImageId "$(cat "$first/image.id")" \
  --arg eifSha256 "$eif_sha256" --arg eifObjectKey "$eif_key" \
  --slurpfile bridgeContext "$first/context.json" \
  --slurpfile builder "$first/builder.json" \
  --slurpfile measurements "$first/measurements.json" \
  '{schemaVersion: 1, sourceCommit: $sourceCommit, sourceDateEpoch: 0,
    bridgeContext: $bridgeContext[0], builder: $builder[0],
    dockerImageId: $dockerImageId, eifSha256: $eifSha256,
    measurements: $measurements[0], eifObjectKey: $eifObjectKey}' \
  > "$first/release.json"

upload() {
  local file=$1 key=$2 checksum attempted head version
  checksum=$(openssl dgst -sha256 -binary "$file" | base64 -w 0)
  if ! attempted=$(aws s3api put-object --bucket "$bucket" --key "$key" --body "$file" \
    --checksum-sha256 "$checksum" --if-none-match '*' --region "$region" 2>&1); then
    [[ $attempted == *PreconditionFailed* || $attempted == *412* ]] || {
      echo "$attempted" >&2
      exit 1
    }
  fi
  head=$(aws s3api head-object --bucket "$bucket" --key "$key" \
    --checksum-mode ENABLED --output json --region "$region")
  [[ $(jq -r .ChecksumSHA256 <<< "$head") == "$checksum" ]] || {
    echo "S3 checksum mismatch: s3://$bucket/$key" >&2
    exit 1
  }
  version=$(jq -er '.VersionId | select(type == "string" and . != "null" and length > 0)' <<< "$head")
  jq -n --arg bucket "$bucket" --arg key "$key" --arg versionId "$version" \
    --arg sha256 "$(sha256sum "$file" | cut -d' ' -f1)" \
    '{bucket: $bucket, key: $key, versionId: $versionId, sha256: $sha256}'
}

eif_ref=$(upload "$eif" "$eif_key")
manifest_ref=$(upload "$first/release.json" "$manifest_key")
receipt=$(jq -n --arg sourceCommit "$source_commit" --argjson eif "$eif_ref" \
  --argjson manifest "$manifest_ref" \
  '{schemaVersion: 1, sourceCommit: $sourceCommit, eif: $eif, manifest: $manifest}')
if [[ -n $receipt_file ]]; then
  mkdir -p "$(dirname "$receipt_file")"
  [[ ! -e $receipt_file ]] || { echo "receipt already exists: $receipt_file" >&2; exit 1; }
  printf '%s\n' "$receipt" > "$receipt_file"
else
  printf '%s\n' "$receipt"
fi
echo "Published s3://$bucket/$manifest_key" >&2

if [[ -n ${GITHUB_STEP_SUMMARY:-} ]]; then
  {
    echo '## Enclave release'
    echo
    echo "- Manifest: \`s3://$bucket/$manifest_key\`"
    echo "- EIF SHA256: \`$eif_sha256\`"
    echo "- PCR0: \`$(jq -r .PCR0 "$first/measurements.json")\`"
    echo "- Source commit: \`$source_commit\`"
  } >> "$GITHUB_STEP_SUMMARY"
fi
