#!/usr/bin/env bash
set -euo pipefail

usage='usage: apply_names_release {accounts UNIT_ID VAR_FILE ACCOUNT_FACTORY_PINS_JSON|name-core UNIT_ID VAR_FILE|forwarding-table UNIT_ID VAR_FILE} RECORDED_CALLS_JSON'
[[ $# -eq 4 || ($# -eq 5 && $1 == accounts) ]] || { echo "$usage" >&2; exit 2; }

project=$1
unit_id=$2
var_file=$(realpath "$3")
extra_file=$(realpath "$4")
calls_file=$(realpath "${5:-$4}")
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd -P)
: "${TARGET_ENVIRONMENT:?TARGET_ENVIRONMENT is required}"

case "$project" in
  accounts) kind=accounts ;;
  name-core) kind=nameCore ;;
  forwarding-table) kind=forwardingTable ;;
  *) echo "$usage" >&2; exit 2 ;;
esac

cd "$root"
workspace=$(bash deployer/bash/etherplan/etherplan_workspace.sh "$TARGET_ENVIRONMENT" "$unit_id")
variables=(--var-file "$var_file" --var "mixer=$(corepack yarn deploy unit_id "$kind" "$unit_id" --mixer)")
plan_file="$root/etherplan/$project/.etherplan/$workspace/plan.json"
resumed_file="$root/etherplan/$project/.etherplan/$workspace/resumed-plan"

# A repoint call conflicts while it expects the zero value; each plan shows what it reads now. Plan again until
# the inputs settle.
if [[ $project != accounts || $# -eq 5 ]]; then
  previous_vars="$(dirname "$var_file")/$project-previous.ethpvars"
  rm -f "$previous_vars.json"
  printf '\n' > "$previous_vars"
  for _ in 1 2 3; do
    status=0
    corepack yarn deploy run_etherplan plan "etherplan/$project" "$workspace" "${variables[@]}" \
      --var-file "$previous_vars" || status=$?
    [[ $status -le 1 && -f $plan_file ]] || exit "$status"
    # An unfinished saved plan has its inputs in it. A new plan cannot give them.
    if [[ -f $resumed_file ]]; then
      corepack yarn deploy names_resumed_plan_inputs "$project" "$plan_file" "$previous_vars"
      break
    fi
    settled=$(cat "$previous_vars")
    corepack yarn deploy names_plan_inputs "$project" "$plan_file" "$calls_file" "$previous_vars"
    [[ $(cat "$previous_vars") != "$settled" ]] || break
  done
  variables+=(--var-file "$previous_vars")
fi
corepack yarn deploy run_etherplan plan "etherplan/$project" "$workspace" "${variables[@]}"
review_args=("$project" "$plan_file")
[[ $project != accounts ]] || review_args+=("$extra_file")
corepack yarn deploy review_names_plan "${review_args[@]}"
if [[ -n ${NAMES_PLAN_DIR:-} && -n ${NAMES_RELEASE_BUCKET:-} ]]; then
  mkdir -p "$NAMES_PLAN_DIR"
  cp "$plan_file" "$NAMES_PLAN_DIR/$project-plan.json"
  corepack yarn deploy publish_names_plan "$plan_file" "$NAMES_RELEASE_BUCKET" \
    "$TARGET_ENVIRONMENT" "$project" "$unit_id" "$project" > "$NAMES_PLAN_DIR/$project-plan-ref.json"
fi
[[ ${NAMES_PLAN_ONLY:-0} != 1 ]] || exit 0

(
  cd "$root/etherplan/$project"
  # Etherplan pins an owner only when the plan has owner actions; pass --owner only then.
  owner_args=()
  if jq -e '.signers.owner != null' ".etherplan/$workspace/plan.json" > /dev/null; then
    owner_args=(--owner "$ETHERPLAN_OWNER")
  fi
  node "$root/node_modules/etherplan/dist/cli.js" schedule --workspace "$workspace" \
    --plan ".etherplan/$workspace/plan.json" \
    --deployers "$ETHERPLAN_DEPLOYERS" "${owner_args[@]}" \
    "${variables[@]}"
)
corepack yarn deploy run_etherplan apply "etherplan/$project" "$workspace" "${variables[@]}"
# After apply the repoint calls hold their new values, so the repeat plan expects those.
repeat_variables=(--var-file "$var_file" --var "mixer=$(corepack yarn deploy unit_id "$kind" "$unit_id" --mixer)")
corepack yarn deploy run_etherplan plan "etherplan/$project" "$workspace" "${repeat_variables[@]}"
corepack yarn deploy verify_names_repeat_plan "$project" "$plan_file"
if [[ -n ${NAMES_PLAN_DIR:-} ]]; then
  cp "$plan_file" "$NAMES_PLAN_DIR/$project-repeat-plan.json"
fi
