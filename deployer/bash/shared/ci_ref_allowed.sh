#!/usr/bin/env bash
# ci_ref_allowed.sh REF: succeeds when the TARGET_ENVIRONMENT profile's ciAllowedRefs (main when unset) lists REF,
# the same refs its CI role trusts.
# ci_ref_allowed.sh --first: prints the first of those refs, which the root drift check plans on.
set -euo pipefail

[[ $# -eq 1 ]] || { echo 'usage: ci_ref_allowed.sh REF|--first' >&2; exit 2; }
environment=${TARGET_ENVIRONMENT:?TARGET_ENVIRONMENT is required}
[[ $environment =~ ^[a-z][a-z0-9-]*$ ]] || { echo "Invalid environment: $environment" >&2; exit 2; }
profile="$(cd "$(dirname "$0")/../../.." && pwd -P)/environments/profiles/$environment.json"
refs=$(jq -ce '.ciAllowedRefs // ["refs/heads/main"]' "$profile")
if [[ $1 == --first ]]; then
  jq -er '.[0]' <<< "$refs"
else
  jq -e --arg ref "$1" 'index($ref) != null' <<< "$refs" > /dev/null
fi
