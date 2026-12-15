#!/usr/bin/env bash
set -euo pipefail
cd -P "$(dirname "$0")/.."

stage=${1:-}
inputs=(Makefile aztec-toolchain.sh ci3 scripts/ci3-build-cache.sh)
shopt -s nullglob

case "$stage" in
  l1)
    inputs+=(l1-contracts package.json yarn.lock deployer)
    generated_inputs=(l1-contracts/src/generated)
    outputs=(dist/l1_contracts/artifacts l1-contracts/.cache/solidity-files-cache.json)
    build=(./l1-contracts/bootstrap.sh build)
    ;;
  typescript)
    inputs+=(yarn-project)
    generated_inputs=(dist/l1_contracts/artifacts noir-projects/*/target)
    outputs=(
      yarn-project/l1-contracts/src/abis
      yarn-project/oxide-lib/src/tee
      yarn-project/noir-contracts.js/artifacts
      yarn-project/noir-contracts.js/src
      yarn-project/noir-contracts.js/codegenCache.json
    )
    for package in yarn-project/*/package.json; do
      if jq -e '(.name | startswith("@")) and (.scripts.build | type == "string")' "$package" >/dev/null; then
        outputs+=("${package%/package.json}/dest")
      fi
    done
    build=(bash -c 'cd yarn-project && ./bootstrap.sh build --skip-install')
    ;;
  *)
    echo "Usage: $0 l1|typescript" >&2
    exit 2
    ;;
esac

if [ "${CI:-0}" != 1 ] || [ "${NO_CACHE:-0}" = 1 ] ||
  [ -z "${CI3_CACHE_BUCKET:-}" ] || [ "$CI3_CACHE_BUCKET" = aztec-ci-artifacts ]; then
  exec "${build[@]}"
fi

if ! changes=$(git status --porcelain --untracked-files=normal --ignore-submodules=none -- "${inputs[@]}") ||
  [ -n "$changes" ]; then
  exec "${build[@]}"
fi

for output in "${outputs[@]}"; do
  if [ -e "$output" ] || [ -L "$output" ]; then
    exec "${build[@]}"
  fi
done

manifest="${outputs[0]}/.ci3-build.sha256"

hash_files() {
  find "$@" -type f ! -path "$manifest" -print0 | LC_ALL=C sort -z | xargs -0 sha256sum
}

# Include generated inputs and tool versions in addition to the tracked build inputs.
hash=$(
  {
    git ls-tree -r -z HEAD -- "${inputs[@]}" &&
      printf '%s\0' "$PWD" "$HOME" "$(uname -s)" "$(uname -m)" "$(node --version)" "${FOUNDRY_PROFILE:-}" &&
      hash_files "${generated_inputs[@]}"
  } | sha256sum | cut -d ' ' -f 1
) || exec "${build[@]}"

output_manifest() (
  cd "$1" || return 1
  local path
  for path in "${outputs[@]}"; do
    [ -e "$path" ] && [ -n "$(find "$path" -type f -size +0c -print -quit)" ] || return 1
  done
  [ -z "$(find "${outputs[@]}" ! -type d ! -type f -print -quit)" ] || return 1
  hash_files "${outputs[@]}"
)

archive="oxide-$stage-$hash.zst"
staging=$(mktemp -d)
manifest_to_remove=''
trap 'rm -rf -- "$staging"; if [ -n "$manifest_to_remove" ]; then rm -f -- "$manifest_to_remove"; fi' EXIT

# Restore only complete output paths from the private cache.
if AWS_EC2_METADATA_DISABLED=false CACHE_LOCAL_DIR='' ci3/cache_download "$archive" "$staging" &&
  [ -z "$(find "$staging" ! -type d ! -type f -print -quit)" ] &&
  [ -s "$staging/$manifest" ] &&
  output_manifest "$staging" > "$staging/actual.sha256" &&
  cmp -s "$staging/$manifest" "$staging/actual.sha256"; then
  rm -f -- "$staging/$manifest"
  for output in "${outputs[@]}"; do
    mkdir -p -- "$(dirname "$output")"
    mv -- "$staging/$output" "$output"
  done
  echo "Restored $stage build outputs."
  exit 0
fi

"${build[@]}"
if output_manifest . > "$staging/built.sha256"; then
  manifest_to_remove=$manifest
  mv -- "$staging/built.sha256" "$manifest"
  AWS_EC2_METADATA_DISABLED=false CACHE_LOCAL_DIR='' S3_FORCE_UPLOAD=1 \
    ci3/cache_upload "$archive" "${outputs[@]}" "$manifest" ||
    echo "Could not save $stage build outputs." >&2
fi
