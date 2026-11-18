#!/usr/bin/env bash
set -uo pipefail

[[ $# -eq 1 ]] || {
  echo 'usage: root_drift.sh ENVIRONMENT; exits 0 when current, 2 when out of date, 1 when the plan fails' >&2
  exit 1
}
environment=$1
plan=$(mktemp)
trap 'rm -f "$plan"' EXIT

"$(dirname "$0")/root_terraform.sh" "$environment" plan -json -detailed-exitcode -lock=false -input=false |
  tee "$plan" | grep --line-buffered '^::add-mask::'
code=${PIPESTATUS[0]}
events() { jq -Rr "fromjson? | $1" "$plan"; }
summary=$(events 'select(.type == "change_summary") | .["@message"]')
if [[ $code -eq 0 ]]; then
  status=current
elif [[ $code -eq 2 && -n $summary ]]; then
  status='out of date'
else
  status='plan failed'
  code=1
fi

events 'select(.type == "diagnostic") | "\(.["@message"]): \(.diagnostic.detail // "")"' >&2
report=$(
  echo "### $environment: $status"
  events 'select(.type == "planned_change" and .change.action != "read") | "- \(.change.resource.addr): \(.change.action)"'
  events 'select(.type == "outputs") | .outputs | to_entries[] | select(.value.action != "noop") | "- output.\(.key): \(.value.action)"'
  [[ -z $summary ]] || echo "$summary"
)
echo "$report"
[[ -z ${GITHUB_STEP_SUMMARY:-} ]] || echo "$report" >> "$GITHUB_STEP_SUMMARY"
exit "$code"
