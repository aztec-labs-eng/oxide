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

# Restores into data.new and swaps it in only when complete. The checksum marker sits inside the data
# directory, so it always names the snapshot it moves with. If the restore fails, the host keeps
# serving the snapshot it has, and the deploy's marker check fails.
# A stopped download leaves the CLI's archive.<random> part file, so cleanup matches archive*.
cleanup() {
  rm -rf "$state"/archive* "$state/data.new" "$state/data.old"
}
# A start stopped mid-swap leaves the old snapshot in data.old with its marker.
[[ -d $state/data || ! -d $state/data.old ]] || mv "$state/data.old" "$state/data"
restore() {
  cleanup
  aws s3 cp --region "$region" --only-show-errors "s3://$bucket/$key" "$state/archive" || return 1
  echo "$sha256  $state/archive" | sha256sum --check --strict --quiet || { echo 'Archive checksum does not match the release' >&2; return 1; }
  mkdir "$state/data.new"
  tar --extract --file "$state/archive" --directory "$state/data.new" --no-same-owner || return 1
  rm "$state/archive"
  touch "$state/data.new/.restored-$sha256"
  if [[ -d $state/data ]]; then mv "$state/data" "$state/data.old" || return 1; fi
  mv "$state/data.new" "$state/data" || return 1
  rm -rf "$state/data.old"
}
if [[ ! -f $state/data/.restored-$sha256 ]] && ! restore; then
  [[ -d $state/data || ! -d $state/data.old ]] || mv "$state/data.old" "$state/data"
  cleanup
  compgen -G "$state/data/.restored-*" >/dev/null || die 'Archive restore failed and no earlier snapshot is on the volume'
  echo 'Archive restore failed; serving the earlier snapshot' >&2
fi
printf '%s\n' "$image_uri" > /run/oxide-snapshot/image-uri
