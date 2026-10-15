#!/usr/bin/env bash
# shellcheck disable=SC2034 # Arrays are consumed by scripts sourcing this file.
image_build_cache_args() {
  IMAGE_BUILD_CACHE_FROM_ARGS=()
  IMAGE_BUILD_CACHE_TO_ARGS=()
  [[ -n ${IMAGE_BUILD_CACHE_REPOSITORY:-} ]] || return 0
  local ref="$IMAGE_BUILD_CACHE_REPOSITORY:$1"
  IMAGE_BUILD_CACHE_FROM_ARGS=(--cache-from "type=registry,ref=$ref")
  IMAGE_BUILD_CACHE_TO_ARGS=(--cache-to "type=registry,ref=$ref,mode=max,oci-mediatypes=true,image-manifest=true,ignore-error=true")
}
