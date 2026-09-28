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
  variables+=(--var "namestack_id=$NAMESTACK_ID")
fi

cd "$root"
corepack yarn deploy run_etherplan plan "etherplan/$release" "$workspace" "${variables[@]}"
(
  cd "$root/etherplan/$release"
  "$root/node_modules/.bin/etherplan" schedule --workspace "$workspace" \
    --plan ".etherplan/$workspace/plan.json" \
    --deployers "$ETHERPLAN_DEPLOYERS" --owner "$ETHERPLAN_OWNER" \
    "${variables[@]}"
)
corepack yarn deploy run_etherplan apply "etherplan/$release" "$workspace" "${variables[@]}"
corepack yarn deploy run_etherplan verify "etherplan/$release" "$workspace" "${variables[@]}"
