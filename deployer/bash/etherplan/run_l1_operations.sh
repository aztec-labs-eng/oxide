#!/usr/bin/env bash
set -euo pipefail

[[ $# -ge 3 ]] || {
  echo 'usage: run_l1_operations {plan|apply|verify|all|status} ENVIRONMENT CHANNEL_ID [--var name=value] [--var-file path.ethpvars]...' >&2
  exit 2
}

phase=$1
environment=$2
channel_id=$3
shift 3
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd -P)
workspace=$(bash "$root/deployer/bash/etherplan/etherplan_workspace.sh" "$environment" "$channel_id")

[[ -z ${TARGET_ENVIRONMENT:-} || $TARGET_ENVIRONMENT == "$environment" ]] || {
  echo "TARGET_ENVIRONMENT $TARGET_ENVIRONMENT differs from $environment" >&2
  exit 2
}
export TARGET_ENVIRONMENT=$environment
export ETHERPLAN_REQUIRE_BACKEND=1
mixer=$(cd "$root" && corepack yarn deploy unit_id channel "$channel_id" --mixer)
pipeline_args=()
case "$phase" in
  plan|apply|all) pipeline_args=(--pipeline) ;;
esac
exec bash "$root/deployer/bash/etherplan/run_etherplan.sh" \
  "$phase" "$root/etherplan/channel" "$workspace" "${pipeline_args[@]}" "$@" \
  --var "mixer=$mixer"
