#!/usr/bin/env bash
set -euo pipefail

usage='usage: apply_names_release {accounts|name-core} UNIT_ID VAR_FILE {ACCOUNT_FACTORY_PINS_JSON|RECORDED_CALLS_JSON}'
[[ $# -eq 4 ]] || { echo "$usage" >&2; exit 2; }

project=$1
unit_id=$2
var_file=$(realpath "$3")
extra_file=$(realpath "$4")
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd -P)
: "${TARGET_ENVIRONMENT:?TARGET_ENVIRONMENT is required}"

case "$project" in
  accounts) kind=accounts ;;
  name-core) kind=nameCore ;;
  *) echo "$usage" >&2; exit 2 ;;
esac

cd "$root"
workspace=$(bash deployer/bash/etherplan/etherplan_workspace.sh "$TARGET_ENVIRONMENT" "$unit_id")
variables=(--var-file "$var_file" --var "mixer=$(corepack yarn deploy unit_id "$kind" "$unit_id" --mixer)")
plan_file="$root/etherplan/$project/.etherplan/$workspace/plan.json"

# A repoint call conflicts while it expects the zero value, and a bless conflicts when its slot is taken; each plan
# shows what they read now. A raised SIPAFactory generation moves the factory, whose repoints only the next plan
# shows, so plan again until the inputs settle.
if [[ $project == name-core ]]; then
  previous_vars="$(dirname "$var_file")/$project-previous.ethpvars"
  factory_file="$(dirname "$var_file")/$project-factory.json"
  rm -f "$previous_vars.json"
  printf '\n' > "$previous_vars"
  for _ in 1 2 3; do
    status=0
    corepack yarn deploy run_etherplan plan "etherplan/$project" "$workspace" "${variables[@]}" \
      --var-file "$previous_vars" || status=$?
    [[ $status -le 1 && -f $plan_file ]] || exit "$status"
    settled=$(cat "$previous_vars")
    corepack yarn deploy names_plan_inputs "$project" "$plan_file" "$extra_file" "$previous_vars" "$factory_file"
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
# After apply the repoint calls hold their new values, so the repeat plan expects those. It keeps a raised
# SIPAFactory generation.
repeat_variables=(--var-file "$var_file" --var "mixer=$(corepack yarn deploy unit_id "$kind" "$unit_id" --mixer)")
if [[ $project == name-core ]]; then
  generation=$(jq -r '.sipaFactoryGeneration // empty' "$previous_vars.json")
  [[ -z $generation ]] || repeat_variables+=(--var "sipaFactoryGeneration=$generation")
fi
corepack yarn deploy run_etherplan plan "etherplan/$project" "$workspace" "${repeat_variables[@]}"
corepack yarn deploy verify_names_repeat_plan "$project" "$plan_file"
if [[ -n ${NAMES_PLAN_DIR:-} ]]; then
  cp "$plan_file" "$NAMES_PLAN_DIR/$project-repeat-plan.json"
fi
