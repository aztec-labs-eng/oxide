#!/usr/bin/env bash
set -euo pipefail

[[ $# -eq 2 ]] || { echo 'usage: etherplan_backend_config PROJECT WORKSPACE' >&2; exit 2; }
project=$1
workspace=$2
backend_environment=${TARGET_ENVIRONMENT:-$workspace}
# A feature project lives at etherplan/features/<name>; the other projects sit directly under etherplan/.
[[ $project =~ ^(features/)?[a-z][a-z0-9-]*$ && $workspace =~ ^[A-Za-z0-9][A-Za-z0-9_-]*$ &&
   $backend_environment =~ ^[a-z][a-z0-9-]*$ ]] || {
  echo 'Invalid Etherplan project, workspace, or backend environment' >&2
  exit 2
}
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd -P)
config="$root/etherplan/.backend/$backend_environment.json"
# Preserve the existing remote state scope when the project directory is renamed.
scope_project=$project
if [[ $project == channel ]]; then
  scope_project=l1-operations
elif [[ $project == features/* ]]; then
  scope_project=feature-${project#features/}
fi
if [[ ! -f $config ]]; then
  [[ ${ETHERPLAN_REQUIRE_BACKEND:-0} != 1 ]] || {
    echo "Missing Etherplan backend config: $config" >&2
    exit 2
  }
  exit 0
fi

output="$root/etherplan/$project/.etherplan/$workspace/backend.json"
mkdir -p "$(dirname "$output")"
if ! jq -e --arg project "$scope_project" --arg environment "$workspace" '
  select((.region | type) == "string" and (.region | startswith("REPLACE_") | not)
    and (.tableName | type) == "string" and (.tableName | startswith("REPLACE_") | not)
    and (.bucket | type) == "string" and (.bucket | startswith("REPLACE_") | not)
    and (.kmsKeyId | type) == "string" and (.kmsKeyId | startswith("REPLACE_") | not)
    and (.confirmations | type) == "number" and .confirmations > 0
    and .confirmations == (.confirmations | floor))
  | {kind:"aws", region, tableName, bucket, kmsKeyId, confirmations,
     scope:{project:$project, environment:$environment, label:(.label // "main")}}
' "$config" > "$output"; then
  echo "Incomplete Etherplan backend config: $config" >&2
  exit 2
fi
printf '%s\n' "$output"
