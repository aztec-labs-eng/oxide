#!/usr/bin/env bash
set -euo pipefail
cd -P "$(dirname "$0")/.."

export NOIR_BUILD_CACHE_HIT=false
if [ "${NO_CACHE:-0}" = 1 ] || [ -z "${CI3_CACHE_BUCKET:-}" ] || [ "$CI3_CACHE_BUCKET" = aztec-ci-artifacts ]; then
  exec ./bootstrap.sh build --reuse-noir-artifacts
fi

inputs=(noir-projects aztec-toolchain.sh bootstrap.sh scripts/ci3-build.sh ci.sh ci3)
changes=$(git status --porcelain --untracked-files=normal --ignore-submodules=none -- "${inputs[@]}")
shopt -s nullglob
existing_targets=(noir-projects/*/target)
if [ -n "$changes" ] || [ "${#existing_targets[@]}" -gt 0 ]; then
  exec ./bootstrap.sh build --reuse-noir-artifacts
fi

targets=()
circuits=()
for manifest in noir-projects/*/Nargo.toml; do
  target="${manifest%/*}/target"
  case "$(sed -n 's/^[[:space:]]*type[[:space:]]*=[[:space:]]*"\([^"]*\)".*/\1/p' "$manifest")" in
    lib) continue ;;
    contract) ;;
    *) circuits+=("$target") ;;
  esac
  targets+=("$target")
done
[ "${#targets[@]}" -gt 0 ] || exec ./bootstrap.sh build --reuse-noir-artifacts
pinned=$(jq -er 'keys[] | split("/") | "noir-projects/\(.[0])/target/\(if .[1] == "vk" then "keys/vk" else .[1] end)"' \
  noir-projects/pinned-noir-artifacts.json)
mapfile -t pinned_outputs <<< "$pinned"

has_noir_outputs() {
  local dir=$1 target artifact
  for target in "${targets[@]}"; do
    local artifacts=("$dir/$target/"*.json)
    [ "${#artifacts[@]}" -gt 0 ] || return 1
    for artifact in "${artifacts[@]}"; do
      [ -f "$artifact" ] && [ -s "$artifact" ] || return 1
    done
  done
  for target in "${circuits[@]}"; do
    [ -s "$dir/$target/keys/vk" ] || return 1
  done
  for artifact in "${pinned_outputs[@]}"; do
    [ -f "$dir/$artifact" ] && [ -s "$dir/$artifact" ] || return 1
  done
}

# Keep paths, modes, and blob IDs in the key. Noir records absolute source paths.
hash=$(
  {
    git ls-tree -r -z HEAD -- "${inputs[@]}"
    printf '%s\0' "$PWD" "$HOME" "${NARGO_HOME:-}" "$(uname -s)" "$(uname -m)" "$(node --version)"
  } | git hash-object --stdin
)
archive="oxide-noir-$hash.zst"
staging=$(mktemp -d)
trap 'rm -rf -- "$staging"' EXIT

# Enable the AWS CLI metadata provider only for cache transfers.
if AWS_EC2_METADATA_DISABLED=false CACHE_LOCAL_DIR='' ci3/cache_download "$archive" "$staging" &&
  has_noir_outputs "$staging" && links=$(find "$staging" -type l -print -quit) && [ -z "$links" ]; then
  for target in "${targets[@]}"; do
    mv -- "$staging/$target" "$target"
  done
  export NOIR_BUILD_CACHE_HIT=true
fi

./bootstrap.sh build --reuse-noir-artifacts
if [ "$NOIR_BUILD_CACHE_HIT" = false ] && [ "${CI:-0}" = 1 ] && has_noir_outputs .; then
  # A successful rebuild replaces a missing or unreadable cache object.
  AWS_EC2_METADATA_DISABLED=false CACHE_LOCAL_DIR='' S3_FORCE_UPLOAD=1 ci3/cache_upload "$archive" "${targets[@]}" ||
    echo "Could not save the Noir build cache." >&2
fi
