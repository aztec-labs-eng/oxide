#!/usr/bin/env bash
set -euo pipefail

if [[ $# -lt 3 || $# -gt 4 ]]; then
  echo 'usage: apply_name_stack_release {stealth-deposit|name-registration|resolver} WORKSPACE VAR_FILE [DERIVED_VAR_FILE]' >&2
  exit 2
fi

release=$1
workspace=$2
var_file=$(realpath "$3")
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd -P)

case "$release" in
  stealth-deposit|name-registration|resolver) ;;
  *) echo "Unknown name-stack release: $release" >&2; exit 2 ;;
esac

variables=(--var-file "$var_file")
if [[ $# -eq 4 ]]; then
  variables+=(--var-file "$(realpath "$4")")
fi
if [[ -n ${NAMESTACK_ID:-} ]]; then
  variables+=(--var "mixer=$(cd "$root" && corepack yarn deploy unit_id nameStack "$NAMESTACK_ID" --mixer)")
fi

cd "$root"
corepack yarn deploy run_etherplan plan "etherplan/$release" "$workspace" "${variables[@]}"
plan_file="$root/etherplan/$release/.etherplan/$workspace/plan.json"
review_args=("$release" "$plan_file")
if [[ $release == name-registration ]]; then
  [[ $# -eq 4 ]] || { echo 'name-registration needs the derived variables written with its account factory pins' >&2; exit 2; }
  review_args+=("$(dirname "$(realpath "$4")")/account-factory-pins.json")
fi
corepack yarn deploy review_name_stack_plan "${review_args[@]}"
if [[ ${NAME_STACK_REQUIRE_REUSE:-0} == 1 ]]; then
  # An existing name stack keeps its contracts. A plan that deploys or calls anything needs a new name stack ID.
  corepack yarn deploy verify_name_stack_repeat_plan "$release" "$plan_file"
fi
if [[ -n ${NAME_STACK_PLAN_DIR:-} && -n ${NAME_STACK_RELEASE_BUCKET:-} ]]; then
  mkdir -p "$NAME_STACK_PLAN_DIR"
  cp "$plan_file" "$NAME_STACK_PLAN_DIR/$release-plan.json"
  corepack yarn deploy publish_name_stack_plan "$plan_file" "$NAME_STACK_RELEASE_BUCKET" \
    "$TARGET_ENVIRONMENT" "$NAMESTACK_ID" "$release" > "$NAME_STACK_PLAN_DIR/$release-plan-ref.json"
fi
(
  cd "$root/etherplan/$release"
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
corepack yarn deploy run_etherplan apply "etherplan/$release" "$workspace" "${variables[@]}"
corepack yarn deploy run_etherplan verify "etherplan/$release" "$workspace" "${variables[@]}"
corepack yarn deploy run_etherplan plan "etherplan/$release" "$workspace" "${variables[@]}"
corepack yarn deploy verify_name_stack_repeat_plan "$release" "$plan_file"
if [[ -n ${NAME_STACK_PLAN_DIR:-} ]]; then
  cp "$plan_file" "$NAME_STACK_PLAN_DIR/$release-repeat-plan.json"
fi
