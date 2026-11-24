#!/usr/bin/env bash
# Plan or apply the Etherplan root of an environment (etherplan/deployment). The environment gives the workspace
# and backend scope, so its current units share one state, one journal and one writer lock.
# INPUTS_JSON is the evidence file of prepare_root_inputs: it names the variable file of the root and the owners.
# The deployer deploys each contract. The Portal owner signs the calls of the role portalOwner, and the name owner
# signs the calls of the role nameOwner. Etherplan pins the address of each role in the plan, and it signs nothing
# with a key that has another address.
set -euo pipefail

usage() {
  echo 'usage: run_deployment_root {plan|apply} ENVIRONMENT INPUTS_JSON' >&2
  exit 2
}

[[ $# -eq 3 ]] || usage
phase=$1
environment=$2
[[ $environment =~ ^[a-z][a-z0-9-]{0,14}[a-z0-9]$ ]] || {
  echo 'Environment must be a 2-16 character lowercase DNS label' >&2
  exit 2
}
[[ -f $3 ]] || { echo "Missing root inputs: $3" >&2; exit 2; }
inputs=$(realpath "$3")
cd "$(dirname "${BASH_SOURCE[0]}")/../../.."
workspace=$environment

[[ -z ${TARGET_ENVIRONMENT:-} || $TARGET_ENVIRONMENT == "$environment" ]] || {
  echo "TARGET_ENVIRONMENT $TARGET_ENVIRONMENT differs from $environment" >&2
  exit 2
}
[[ $(jq -er '.environment' "$inputs") == "$environment" ]] || {
  echo "The root inputs belong to another environment than $environment" >&2
  exit 2
}
export TARGET_ENVIRONMENT=$environment
export ETHERPLAN_REQUIRE_BACKEND=1
variables=(--var-file "$(jq -er '.varFile' "$inputs")")

case "$phase" in
  plan)
    # A deployment without name units has no call of the role nameOwner.
    ETHERPLAN_NAMED_SIGNERS=$(jq -ce '
      {portalOwner: .bridgeFactory.owner} +
      (if .accounts then {nameOwner: .accounts.selection.owner} else {} end)' "$inputs")
    export ETHERPLAN_NAMED_SIGNERS
    exec bash deployer/bash/etherplan/run_etherplan.sh plan etherplan/deployment "$workspace" --pipeline \
      "${variables[@]}"
    ;;
  apply)
    # The saved plan can be the unfinished plan of an interrupted apply. The check applies to it too.
    node deployer/dist/cli.js check_root_plan "etherplan/deployment/.etherplan/$workspace/plan.json" "$inputs"
    key() { OWNER_KEYSTORE_JSON=$1 OWNER_KEYSTORE_PASSWORD=$2 bash deployer/bash/shared/decrypt_keystore.sh; }
    portal_owner_key=$(key "${PORTAL_OWNER_KEYSTORE_JSON:?PORTAL_OWNER_KEYSTORE_JSON is required}" \
      "${PORTAL_OWNER_KEYSTORE_PASSWORD:?PORTAL_OWNER_KEYSTORE_PASSWORD is required}")
    name_owner_key=$(key "${NAME_OWNER_KEYSTORE_JSON:?NAME_OWNER_KEYSTORE_JSON is required}" \
      "${NAME_OWNER_KEYSTORE_PASSWORD:?NAME_OWNER_KEYSTORE_PASSWORD is required}")
    if [[ ${GITHUB_ACTIONS:-} == true ]]; then
      printf '::add-mask::%s\n' "$portal_owner_key" "$name_owner_key"
    fi
    NAMED_SIGNER_PRIVATE_KEYS=$(printf '{"portalOwner":"%s","nameOwner":"%s"}' "$portal_owner_key" "$name_owner_key")
    export NAMED_SIGNER_PRIVATE_KEYS
    exec bash deployer/bash/etherplan/run_etherplan.sh apply etherplan/deployment "$workspace" --pipeline \
      "${variables[@]}"
    ;;
  *) usage ;;
esac
