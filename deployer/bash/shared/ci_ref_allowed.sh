#!/usr/bin/env bash
# ci_ref_allowed.sh REF: succeeds when the TARGET_ENVIRONMENT profile's ciAllowedRefs (main when unset) lists REF,
# the same refs its CI role trusts.
set -euo pipefail

[[ $# -eq 1 ]] || { echo 'usage: ci_ref_allowed.sh REF' >&2; exit 2; }
environment=${TARGET_ENVIRONMENT:?TARGET_ENVIRONMENT is required}
[[ $environment =~ ^[a-z][a-z0-9-]*$ ]] || { echo "Invalid environment: $environment" >&2; exit 2; }
profile="$(cd "$(dirname "$0")/../../.." && pwd -P)/environments/profiles/$environment.json"
jq -e --arg ref "$1" '(.ciAllowedRefs // ["refs/heads/main"]) | index($ref) != null' "$profile" > /dev/null
