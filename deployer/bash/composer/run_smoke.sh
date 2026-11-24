#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../../.."
[[ $# == 7 ]] || { echo "usage: run_smoke.sh BUCKET ENVIRONMENT ACCOUNTS_REF NAME_CORE_REF FORWARDING_TABLE_REF OPERATOR_REF OUT_DIR" >&2; exit 1; }

corepack yarn deploy build_l1_stealth_deposit_contracts
corepack yarn deploy build_l1_name_registration_contracts
corepack yarn deploy build_l1_resolver_contracts
source deployer/bash/shared/load_deploy_env.sh ETH_RPC_URL=L1_RPC_URL AZTEC_NODE_API_KEY \
  OWNER_KEYSTORE_JSON=NAME_OWNER_KEYSTORE_JSON OWNER_KEYSTORE_PASSWORD=NAME_OWNER_KEYSTORE_PASSWORD \
  DOMAIN_OWNER_KEYSTORE_JSON DOMAIN_OWNER_KEYSTORE_PASSWORD
OWNER_PRIVATE_KEY=$(bash deployer/bash/shared/decrypt_keystore.sh)
if [[ ${GITHUB_ACTIONS:-} == true ]]; then
  echo "::add-mask::$OWNER_PRIVATE_KEY"
fi
export OWNER_PRIVATE_KEY
DOMAIN_OWNER_PRIVATE_KEY=$(OWNER_KEYSTORE_JSON=$DOMAIN_OWNER_KEYSTORE_JSON \
  OWNER_KEYSTORE_PASSWORD=$DOMAIN_OWNER_KEYSTORE_PASSWORD bash deployer/bash/shared/decrypt_keystore.sh)
if [[ ${GITHUB_ACTIONS:-} == true ]]; then
  echo "::add-mask::$DOMAIN_OWNER_PRIVATE_KEY"
fi
export DOMAIN_OWNER_PRIVATE_KEY
corepack yarn deploy names_smoke "$@"
