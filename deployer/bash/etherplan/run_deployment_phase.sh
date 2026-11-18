#!/usr/bin/env bash
set -euo pipefail

[[ $# -eq 3 && ( $1 == plan || $1 == apply || $1 == all ) ]] || {
  echo 'usage: run_deployment_phase {plan|apply|all} INPUT_JSON OUTPUT_DIR' >&2; exit 2;
}
phase=$1
input=$(realpath "$2")
mkdir -p "$3"
directory=$(realpath "$3")
repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd -P)
: "${ETH_RPC_URL:?ETH_RPC_URL is required}"
: "${ETHERPLAN_DEPLOYERS:?ETHERPLAN_DEPLOYERS is required}"
: "${ETHERPLAN_MAX_SPEND_WEI:?ETHERPLAN_MAX_SPEND_WEI is required}"
: "${ETHERPLAN_NAMED_SIGNERS:?ETHERPLAN_NAMED_SIGNERS is required}"
cli="$repo_root/node_modules/etherplan/dist/cli.js"
manifest="$directory/workspace.json"
plan="$directory/plan.json"

# Recheck the checkpointed token bindings before planning and before applying a saved plan.
node "$repo_root/deployer/dist/cli.js" prepare_deployment_phase "$input" "$directory"
if [[ $phase != apply ]]; then
  node "$cli" plan --workspace-manifest "$manifest" --pipeline \
    --deployers "$ETHERPLAN_DEPLOYERS" --named-signers "$ETHERPLAN_NAMED_SIGNERS" \
    --max-spend-wei "$ETHERPLAN_MAX_SPEND_WEI" --out "$plan"
fi
if [[ $phase != plan ]]; then
  [[ -f $plan ]] || { echo "Missing saved phase plan: $plan" >&2; exit 1; }
  signer_module=${ETHERPLAN_SIGNER_MODULE:-$repo_root/deployer/dist/etherplan/etherplan_signer.js}
  node "$repo_root/deployer/dist/cli.js" verify_deployment_phase_plan "$manifest" "$plan"
  started=$SECONDS
  lock_wait=${ETHERPLAN_LOCK_WAIT_SECONDS:-3600}
  [[ $lock_wait =~ ^[0-9]+$ ]] || { echo 'Invalid ETHERPLAN_LOCK_WAIT_SECONDS' >&2; exit 2; }
  errors="$directory/apply.stderr.log"
  while :; do
    status=0
    node "$cli" apply --plan "$plan" --pipeline --signer-module "$signer_module" --json \
      2>&1 > "$directory/apply-report.json" | tee "$errors" >&2 || status=${PIPESTATUS[0]}
    [[ $status -ne 0 ]] && grep -Eq 'state-locked:|Writer lock is held by ' "$errors" || break
    (( SECONDS - started < lock_wait )) || break
    sleep 5
  done
  [[ $status -eq 0 ]] || exit "$status"
  phase_name=$(jq -er .phase "$input" | tr '[:upper:]' '[:lower:]')
  node "$repo_root/deployer/dist/cli.js" record_receipt_waits apply deployment-phase \
    "${TARGET_ENVIRONMENT:-local}__phase-$phase_name" "$directory/apply-report.json" "$((SECONDS - started))"
fi
