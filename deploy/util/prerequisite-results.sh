#!/usr/bin/env bash
# shellcheck shell=bash

oxide::results_begin() {
  OXIDE_RESULTS_FILE="$(mktemp "${TMPDIR:-/tmp}/oxide-prerequisites.XXXXXX")"
  export OXIDE_RESULTS_FILE
}

oxide::results_cleanup() {
  [ -z "${OXIDE_RESULTS_FILE:-}" ] || rm -f "$OXIDE_RESULTS_FILE"
}

oxide::result() {
  local id="$1" status="$2" detail="$3" handoff="${4:-}"
  case "$status" in OK|MISSING|MISMATCH|DENIED|PENDING) ;; *) echo "ERROR: invalid prerequisite status '$status'." >&2; return 2 ;; esac
  jq -cn --arg id "$id" --arg status "$status" --arg detail "$detail" --arg handoff "$handoff" \
    '{id:$id,status:$status,detail:$detail} + (if $handoff == "" then {} else {handoff:$handoff} end)' \
    >>"$OXIDE_RESULTS_FILE"
}

oxide::results_json() {
  jq -cs --arg env "$ENV_NAME" '{schema_version:1,environment:$env,components:.,ready:all(.[];.status == "OK")}' \
    "$OXIDE_RESULTS_FILE"
}

oxide::results_print() {
  if [ "${OXIDE_JSON_OUTPUT:-false}" = true ]; then
    oxide::results_json
  else
    printf '%-28s %-10s %s\n' COMPONENT STATUS DETAIL
    printf '%-28s %-10s %s\n' '----------------------------' '----------' '------'
    jq -r '. | [.id,.status,.detail] | @tsv' "$OXIDE_RESULTS_FILE" \
      | while IFS=$'\t' read -r id status detail; do printf '%-28s %-10s %s\n' "$id" "$status" "$detail"; done
    jq -r 'select(.handoff) | "\nHandoff: " + .handoff' "$OXIDE_RESULTS_FILE"
  fi
}

oxide::results_exit_code() {
  jq -e -s 'all(.[]; .status == "OK")' "$OXIDE_RESULTS_FILE" >/dev/null && return 0
  return 3
}

oxide::aws_failure_status() {
  case "$1" in
    *AccessDenied*|*Unauthorized*|*not\ authorized*|*Forbidden*) printf DENIED ;;
    *NoSuchEntity*|*NotFound*|*not\ found*|*404*) printf MISSING ;;
    *) printf DENIED ;;
  esac
}

oxide::normalize_fqdn() {
  local value="${1%.}"
  printf '%s' "$value" | tr '[:upper:]' '[:lower:]'
}
