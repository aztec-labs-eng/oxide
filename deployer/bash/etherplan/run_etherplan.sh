#!/usr/bin/env bash
set -euo pipefail

usage() {
  echo 'usage: run_etherplan {init|plan|apply|verify|all|status} SPEC_DIRECTORY [WORKSPACE] [--reconfigure] [--parallel] [--pipeline] [--var name=value] [--var-file path.ethpvars]...' >&2
  exit 2
}

[[ $# -ge 2 ]] || usage
phase=$1
case "$phase" in
  init|plan|apply|verify|all|status) ;;
  *) usage ;;
esac

[[ -d $2 ]] || { echo "Spec directory does not exist: $2" >&2; exit 2; }
spec_dir=$(cd "$2" && pwd -P)
[[ -f $spec_dir/main.ethp ]] || { echo "Missing Etherplan project entry point: $spec_dir/main.ethp" >&2; exit 2; }
shift 2
workspace=${ETHP_WORKSPACE:-local}
if [[ $# -gt 0 && $1 != --* ]]; then
  workspace=$1
  shift
fi
[[ $workspace =~ ^[A-Za-z0-9][A-Za-z0-9_-]*$ ]] || { echo "Invalid Etherplan workspace: $workspace" >&2; exit 2; }
variable_args=()
parallel_args=()
pipeline_args=()
reconfigure_args=()
caller_dir=$PWD
while [[ $# -gt 0 ]]; do
  case "$1" in
    --parallel)
      [[ $phase == plan || $phase == apply || $phase == all ]] || usage
      parallel_args=(--parallel)
      shift
      ;;
    --pipeline)
      [[ $phase == plan || $phase == apply || $phase == all ]] || usage
      pipeline_args=(--pipeline)
      shift
      ;;
    --reconfigure)
      [[ $phase == init ]] || usage
      reconfigure_args=(--reconfigure)
      shift
      ;;
    --var)
      [[ $# -ge 2 ]] || usage
      variable_args+=("$1" "$2")
      shift 2
      ;;
    --var-file)
      [[ $# -ge 2 ]] || usage
      if [[ $2 = /* ]]; then
        variable_args+=(--var-file "$2")
      else
        variable_args+=(--var-file "$caller_dir/$2")
      fi
      shift 2
      ;;
    *) usage ;;
  esac
done
plan="$spec_dir/.etherplan/$workspace/plan.json"
# The plan phase writes this file when it gives an unfinished saved plan again in place of a new plan.
resumed="$spec_dir/.etherplan/$workspace/resumed-plan"
repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd -P)
# Etherplan is a dependency of the deployer. Node finds it in deployer/node_modules first, then in the root, where Yarn
# hoists it.
etherplan="$repo_root/deployer/node_modules/etherplan/dist/cli.js"
[[ -f $etherplan ]] || etherplan="$repo_root/node_modules/etherplan/dist/cli.js"
[[ -f $etherplan ]] || { echo 'Install root Yarn dependencies before running Etherplan' >&2; exit 2; }
: "${ETH_RPC_URL:?ETH_RPC_URL is required}"
backend_args=()
project=$(basename "$spec_dir")
backend=$(bash "$repo_root/deployer/bash/etherplan/etherplan_backend_config.sh" "$project" "$workspace")
if [[ -n $backend ]]; then
  backend_args=(--backend "$backend")
  AWS_REGION=$(jq -er '.region' "$backend")
  export AWS_REGION
fi
if [[ ( $phase == init || $phase == status ) && ${#backend_args[@]} -eq 0 ]]; then
  echo "Etherplan $phase requires a backend config" >&2
  exit 2
fi
cd "$spec_dir"

run_init() {
  node "$etherplan" init --workspace "$workspace" "${backend_args[@]}" "${reconfigure_args[@]}" "${variable_args[@]}"
}

ensure_backend_initialized() {
  if [[ -n $backend && ! -f $spec_dir/.etherplan/$workspace/backend-init.json ]]; then
    run_init
  fi
}

# With a backend, Etherplan applies no other plan while a saved plan has an unfinished transaction. A new plan also
# cannot verify the contracts that the interrupted apply deployed. Thus the plan phase gives the unfinished saved
# plan again, and the apply phase continues it. Apply refuses the saved plan when the spec or an artifact of this run
# differs from the inputs of the plan; then run the commit and the inputs of the interrupted run again.
resume_unfinished_plan() {
  local hash
  hash=$(node "$etherplan" unfinished "${backend_args[@]}" --out "$plan" | jq -er '.planHash // ""') || exit $?
  [[ -n $hash ]] || return 1
  printf '%s\n' "$hash" > "$resumed"
  local notice="Etherplan plan $hash of $project ($workspace) has an unfinished transaction."
  notice+=" This run makes no new plan and continues that plan."
  if [[ ${GITHUB_ACTIONS:-} == true ]]; then
    echo "::warning::$notice"
  fi
  echo "$notice" >&2
}

run_plan() {
  : "${ETHERPLAN_DEPLOYERS:?ETHERPLAN_DEPLOYERS is required for plan}"
  : "${ETHERPLAN_MAX_SPEND_WEI:?ETHERPLAN_MAX_SPEND_WEI is required for plan}"
  [[ $ETHERPLAN_MAX_SPEND_WEI =~ ^[0-9]+$ ]] || { echo 'ETHERPLAN_MAX_SPEND_WEI must be an unsigned integer' >&2; exit 2; }
  owner_args=()
  if [[ -n ${ETHERPLAN_OWNER:-} ]]; then
    owner_args=(--owner "$ETHERPLAN_OWNER")
  fi
  # A project with named signer roles gives the address of each role as a JSON object.
  named_args=()
  if [[ -n ${ETHERPLAN_NAMED_SIGNERS:-} ]]; then
    named_args=(--named-signers "$ETHERPLAN_NAMED_SIGNERS")
  fi
  mkdir -p "$(dirname "$plan")"
  rm -f "$plan" "$resumed"
  node "$etherplan" validate --workspace "$workspace" "${variable_args[@]}"
  ensure_backend_initialized
  if [[ -n $backend ]] && resume_unfinished_plan; then
    return
  fi
  node "$etherplan" plan --workspace "$workspace" --deployers "$ETHERPLAN_DEPLOYERS" \
    "${parallel_args[@]}" "${pipeline_args[@]}" \
    "${owner_args[@]}" "${named_args[@]}" --max-spend-wei "$ETHERPLAN_MAX_SPEND_WEI" --out "$plan" \
    "${backend_args[@]}" "${variable_args[@]}"
}

run_apply() {
  [[ -f $plan ]] || { echo "Missing saved plan: $plan" >&2; exit 2; }
  ensure_backend_initialized
  signer_args=()
  if [[ -n $backend ]]; then
    signer_module=${ETHERPLAN_SIGNER_MODULE:-$repo_root/deployer/dist/etherplan/etherplan_signer.js}
    [[ -f $signer_module ]] || { echo "Missing Etherplan signer module: $signer_module" >&2; exit 2; }
    signer_args=(--signer-module "$(realpath "$signer_module")")
  fi
  # Apply takes its spend cap from the plan. The cap of this run can only lower it, also for a saved plan that an
  # earlier run made.
  spend_args=()
  if [[ -n ${ETHERPLAN_MAX_SPEND_WEI:-} ]]; then
    [[ $ETHERPLAN_MAX_SPEND_WEI =~ ^[0-9]+$ ]] || { echo 'ETHERPLAN_MAX_SPEND_WEI must be an unsigned integer' >&2; exit 2; }
    spend_args=(--max-spend-wei "$ETHERPLAN_MAX_SPEND_WEI")
  fi
  # Etherplan takes one writer lock per signer before it signs anything and fails at once when another apply
  # holds it. Wait for that apply to finish, then apply the same plan: its nonces are read under the lock.
  local wait=${ETHERPLAN_LOCK_WAIT_SECONDS:-3600} started=$SECONDS errors status
  [[ $wait =~ ^[0-9]+$ ]] || { echo 'ETHERPLAN_LOCK_WAIT_SECONDS must be an unsigned integer' >&2; exit 2; }
  errors=$(mktemp)
  while :; do
    status=0
    node "$etherplan" apply --workspace "$workspace" --plan "$plan" \
      "${parallel_args[@]}" "${pipeline_args[@]}" "${spend_args[@]}" \
      "${backend_args[@]}" "${signer_args[@]}" "${variable_args[@]}" 2> "$errors" || status=$?
    cat "$errors" >&2
    [[ $status -ne 0 ]] && grep -q 'Writer lock is held by ' "$errors" || break
    if (( SECONDS - started >= wait )); then
      echo "Gave up after waiting ${wait}s for the Etherplan writer lock" >&2
      break
    fi
    echo 'Waiting 30s for the Etherplan writer lock' >&2
    sleep 30
  done
  rm -f "$errors"
  return "$status"
}

run_verify() {
  ensure_backend_initialized
  node "$etherplan" verify --workspace "$workspace" "${backend_args[@]}" "${variable_args[@]}"
}

case "$phase" in
  init) run_init ;;
  plan) run_plan ;;
  apply) run_apply ;;
  verify) run_verify ;;
  status) node "$etherplan" status --plan "$plan" "${backend_args[@]}" ;;
  all) run_plan; run_apply ;;
esac
