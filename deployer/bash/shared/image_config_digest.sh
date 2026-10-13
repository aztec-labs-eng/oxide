#!/usr/bin/env bash
set -euo pipefail

[[ $# -eq 1 ]] || { echo 'usage: image_config_digest.sh IMAGE_TAG' >&2; exit 2; }

# Docker's save manifest names the config blob by its content digest on both
# the classic image store (<digest>.json) and the containerd store
# (blobs/sha256/<digest>).
config_path=$(docker image save "$1" | tar -xOf - manifest.json |
  jq -er 'if type == "array" and length == 1 then .[0].Config else empty end')
case $config_path in
  blobs/sha256/*) config_hash=${config_path#blobs/sha256/} ;;
  *.json) config_hash=${config_path%.json} ;;
  *) echo 'Docker save did not report a config blob' >&2; exit 1 ;;
esac
[[ $config_hash =~ ^[a-f0-9]{64}$ ]] || {
  echo 'Docker save reported an invalid config digest' >&2
  exit 1
}
printf 'sha256:%s\n' "$config_hash"
