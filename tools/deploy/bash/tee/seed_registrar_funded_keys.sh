#!/usr/bin/env bash
# Assemble the registrar's funded-keys secret from its separate inputs and seed it.
# With none of the registrar's own keys set, only check that the secret already has a value.
set -euo pipefail

[[ $# -eq 1 ]] || { echo 'usage: seed_registrar_funded_keys.sh SERVICES_OUTPUTS_JSON' >&2; exit 2; }
outputs=$1
root=$(cd "$(dirname "$0")/../../../.." && pwd)

own=(REGISTRAR_L1_PRIVATE_KEY REGISTRAR_AZTEC_OPERATOR_SECRET REGISTRAR_AZTEC_OPERATOR_SALT)
endpoints=(REGISTRAR_L1_RPC_URL REGISTRAR_AZTEC_NODE_URL REGISTRAR_AZTEC_NODE_API_KEY)
present=0
for name in "${own[@]}"; do
  [[ -z ${!name:-} ]] || present=$((present + 1))
done

if [[ $present -eq ${#own[@]} ]]; then
  for name in "${endpoints[@]}"; do
    [[ -n ${!name:-} ]] || { echo "$name is required to seed the registrar keys" >&2; exit 2; }
  done
  TEE_REGISTRAR_FUNDED_KEYS=$(jq -cn '{
    L1_RPC_URL: env.REGISTRAR_L1_RPC_URL,
    L1_PRIVATE_KEY: env.REGISTRAR_L1_PRIVATE_KEY,
    AZTEC_NODE_URL: env.REGISTRAR_AZTEC_NODE_URL,
    AZTEC_NODE_API_KEY: env.REGISTRAR_AZTEC_NODE_API_KEY,
    AZTEC_OPERATOR_SECRET: env.REGISTRAR_AZTEC_OPERATOR_SECRET,
    AZTEC_OPERATOR_SALT: env.REGISTRAR_AZTEC_OPERATOR_SALT
  }')
  export TEE_REGISTRAR_FUNDED_KEYS
elif [[ $present -ne 0 ]]; then
  echo "Set all of ${own[*]}, or none to keep the seeded value" >&2
  exit 2
fi

exec bash "$root/tools/deploy/bash/shared/seed_secrets.sh" "$root/infra/tee/env.json" "$outputs" \
  --require TEE_REGISTRAR_FUNDED_KEYS
