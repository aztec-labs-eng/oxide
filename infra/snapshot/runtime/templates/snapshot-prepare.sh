#!/bin/bash
# Restores the release's snapshot archive onto the state volume, once for each archive checksum.
set -euo pipefail
bootstrap=/etc/oxide/snapshot-bootstrap.json
state=/var/lib/oxide-snapshot
die() { echo "$*" >&2; exit 1; }

region=$(jq -er .region "$bootstrap")
release=$(aws ssm get-parameter --region "$region" --name "$(jq -er .release_parameter "$bootstrap")" \
  --query Parameter.Value --output text)
image_uri=$(jq -er .image_uri <<<"$release")
bucket=$(jq -er .archive_bucket <<<"$release")
key=$(jq -er .archive_key <<<"$release")
sha256=$(jq -er .archive_sha256 <<<"$release")
[[ $image_uri =~ ^[^/]+\.amazonaws\.com/[^@]+@sha256:[0-9a-f]{64}$ ]] ||
  die 'Release image must be an ECR image pinned by SHA-256 digest'
[[ $sha256 =~ ^[0-9a-f]{64}$ ]] || die 'Invalid archive checksum'
mountpoint -q "$state" || die 'Snapshot state volume is not mounted'
# Picks up a larger volume_size_gb.
xfs_growfs "$state" >/dev/null

# Restores into data.new and swaps it in only when complete. If the restore fails, the host keeps
# serving the snapshot it has, and the deploy's marker check fails.
restore() {
  rm -rf "$state/archive" "$state/data.new"
  aws s3 cp --region "$region" --only-show-errors "s3://$bucket/$key" "$state/archive" || return 1
  echo "$sha256  $state/archive" | sha256sum --check --strict --quiet || { echo 'Archive checksum does not match the release' >&2; return 1; }
  mkdir "$state/data.new"
  tar --extract --file "$state/archive" --directory "$state/data.new" --no-same-owner || return 1
  rm -rf "$state/archive" "$state/data" "$state"/restored-*
  mv "$state/data.new" "$state/data" || return 1
  touch "$state/restored-$sha256"
}
if [[ ! -f $state/restored-$sha256 ]] && ! restore; then
  rm -rf "$state/archive" "$state/data.new"
  compgen -G "$state/restored-*" >/dev/null || die 'Archive restore failed and no earlier snapshot is on the volume'
  echo 'Archive restore failed; serving the earlier snapshot' >&2
fi
printf '%s\n' "$image_uri" > /run/oxide-snapshot/image-uri
