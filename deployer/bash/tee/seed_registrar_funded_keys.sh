#!/usr/bin/env bash
# Seed this fleet's signing identities into its own Secrets Manager containers.
set -euo pipefail
[[ $# -eq 1 ]] || { echo 'usage: seed_registrar_funded_keys.sh SERVICES_OUTPUTS_JSON' >&2; exit 2; }
outputs=$1
root=$(cd "$(dirname "$0")/../../.." && pwd)
: "${TARGET_ENVIRONMENT:?}" "${TEE_FLEET_ID:?}"
jq -e '.secret_arns.value["registrar/l1-private-key"] and
  .secret_arns.value["registrar/operator"]' "$outputs" >/dev/null
node "$root/deployer/dist/cli.js" seed_aws_params "$TARGET_ENVIRONMENT" \
  --stack "$TEE_FLEET_ID" --kind fleet --secrets-only
