#!/usr/bin/env bash
set -euo pipefail

_OXIDE_DNS_LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=./environment.sh
source "$_OXIDE_DNS_LIB_DIR/environment.sh"
# shellcheck source=./prerequisite-results.sh
source "$_OXIDE_DNS_LIB_DIR/prerequisite-results.sh"

oxide::dns_contract() {
  OXIDE_ENV_JSON="$(oxide::environment_json "$ENV_NAME")" || return 2
  OXIDE_ACCOUNT_ID="$(jq -er '.aws.account_id' <<<"$OXIDE_ENV_JSON")"
  OXIDE_EDGE_ENABLED="$(jq -r '.public_edge.enabled' <<<"$OXIDE_ENV_JSON")"
  if [ "$OXIDE_EDGE_ENABLED" = true ]; then
    OXIDE_ZONE_NAME="$(jq -er '.public_edge.zone_name' <<<"$OXIDE_ENV_JSON")"
    OXIDE_DELEGATION_MODE="$(jq -er '.public_edge.delegation.mode' <<<"$OXIDE_ENV_JSON")"
    OXIDE_PARENT_ZONE_NAME="$(jq -er '.public_edge.delegation.parent_zone_name' <<<"$OXIDE_ENV_JSON")"
  fi
}

oxide::dns_exact_zones() {
  local name="$1" response
  response="$(aws route53 list-hosted-zones-by-name --dns-name "$name" --output json 2>&1)" || {
    OXIDE_DNS_ERROR="$response"
    return 1
  }
  jq -c --arg name "$(oxide::normalize_fqdn "$name")" \
    '[.HostedZones[] | select((.Name | ascii_downcase | rtrimstr(".")) == $name and .Config.PrivateZone == false)]' \
    <<<"$response"
}

oxide::dns_all_exact_zones() {
  local name="$1" response
  response="$(aws route53 list-hosted-zones-by-name --dns-name "$name" --output json 2>&1)" || {
    OXIDE_DNS_ERROR="$response"
    return 1
  }
  jq -c --arg name "$(oxide::normalize_fqdn "$name")" \
    '[.HostedZones[] | select((.Name | ascii_downcase | rtrimstr(".")) == $name)]' <<<"$response"
}

oxide::dns_check_into_results() {
  oxide::dns_contract || { oxide::result dns.contract MISMATCH "invalid environment DNS contract"; return; }
  if [ "$OXIDE_EDGE_ENABLED" != true ]; then
    oxide::result dns.zone OK "public edge is explicitly disabled"
    oxide::result dns.delegation OK "public edge is explicitly disabled"
    return
  fi

  local all_zones zones count zone_response nameservers handoff
  if ! all_zones="$(oxide::dns_all_exact_zones "$OXIDE_ZONE_NAME")"; then
    oxide::result dns.zone "$(oxide::aws_failure_status "$OXIDE_DNS_ERROR")" "cannot inspect public hosted zones"
    oxide::result dns.delegation PENDING "hosted zone is not available"
    return
  fi
  zones="$(jq -c '[.[] | select(.Config.PrivateZone == false)]' <<<"$all_zones")"
  count="$(jq 'length' <<<"$zones")"
  if [ "$count" -eq 0 ]; then
    if [ "$(jq 'length' <<<"$all_zones")" -gt 0 ]; then
      oxide::result dns.zone MISMATCH "only private hosted zones match ${OXIDE_ZONE_NAME}; a public zone is required"
      oxide::result dns.delegation PENDING "resolve the hosted-zone visibility mismatch explicitly"
    else
      oxide::result dns.zone MISSING "public hosted zone ${OXIDE_ZONE_NAME} does not exist"
      oxide::result dns.delegation PENDING "create the child hosted zone before delegation"
    fi
    return
  fi
  if [ "$count" -ne 1 ]; then
    oxide::result dns.zone MISMATCH "${count} exact public hosted zones exist; refusing to choose"
    oxide::result dns.delegation PENDING "remove the hosted-zone ambiguity explicitly"
    return
  fi

  OXIDE_ZONE_ID="$(jq -er '.[0].Id | sub("^/hostedzone/";"")' <<<"$zones")"
  if ! zone_response="$(aws route53 get-hosted-zone --id "$OXIDE_ZONE_ID" --output json 2>&1)"; then
    oxide::result dns.zone "$(oxide::aws_failure_status "$zone_response")" "cannot read hosted zone ${OXIDE_ZONE_ID}"
    oxide::result dns.delegation PENDING "hosted-zone name servers are unavailable"
    return
  fi
  nameservers="$(jq -c '[.DelegationSet.NameServers[] | ascii_downcase | rtrimstr(".")] | sort' <<<"$zone_response")"
  OXIDE_ZONE_NAME_SERVERS="$nameservers"
  handoff="${OXIDE_ZONE_NAME} NS 300 $(jq -r 'join(",")' <<<"$nameservers")"
  oxide::result dns.zone OK "public hosted zone ${OXIDE_ZONE_ID}"

  if [ "$OXIDE_DELEGATION_MODE" = external ]; then
    if ! command -v dig >/dev/null 2>&1; then
      oxide::result dns.delegation PENDING "public DNS resolver tool 'dig' is unavailable" "$handoff"
      return
    fi
    local public_ns
    public_ns="$(dig @1.1.1.1 +short NS "$OXIDE_ZONE_NAME" 2>/dev/null | tr '[:upper:]' '[:lower:]' | sed 's/\.$//' | jq -Rsc 'split("\n") | map(select(length > 0)) | sort')"
    if [ "$public_ns" = "$nameservers" ]; then
      oxide::result dns.delegation OK "external parent delegates to the child zone"
    else
      oxide::result dns.delegation PENDING "external parent delegation is not publicly visible" "$handoff"
    fi
    return
  fi

  local parents parent_count parent_id records record_count actual
  if ! parents="$(oxide::dns_exact_zones "$OXIDE_PARENT_ZONE_NAME")"; then
    oxide::result dns.delegation "$(oxide::aws_failure_status "$OXIDE_DNS_ERROR")" "cannot inspect parent hosted zone"
    return
  fi
  parent_count="$(jq 'length' <<<"$parents")"
  if [ "$parent_count" -ne 1 ]; then
    oxide::result dns.delegation MISMATCH "expected one public parent zone ${OXIDE_PARENT_ZONE_NAME}, found ${parent_count}"
    return
  fi
  parent_id="$(jq -er '.[0].Id | sub("^/hostedzone/";"")' <<<"$parents")"
  if ! records="$(aws route53 list-resource-record-sets --hosted-zone-id "$parent_id" --output json 2>&1)"; then
    oxide::result dns.delegation "$(oxide::aws_failure_status "$records")" "cannot inspect parent delegation records"
    return
  fi
  actual="$(jq -c --arg name "${OXIDE_ZONE_NAME}." '[.ResourceRecordSets[] | select(.Type == "NS" and (.Name | ascii_downcase) == $name) | [.ResourceRecords[].Value | ascii_downcase | rtrimstr(".")] | sort] | if length == 1 then .[0] else . end' <<<"$records")"
  record_count="$(jq 'length' <<<"$actual")"
  if [ "$record_count" -eq 0 ]; then
    oxide::result dns.delegation MISSING "parent NS delegation does not exist" "$handoff"
  elif [ "$actual" = "$nameservers" ]; then
    oxide::result dns.delegation OK "same-account parent delegation matches"
  else
    oxide::result dns.delegation MISMATCH "parent NS record conflicts; normal provision will not overwrite it" "$handoff"
  fi
}

oxide::dns_create_zone() {
  local response
  response="$(aws route53 create-hosted-zone --name "$OXIDE_ZONE_NAME" \
    --caller-reference "oxide-${OXIDE_ACCOUNT_ID}-${ENV_NAME}-environment-contract-v1" \
    --hosted-zone-config "Comment=Oxide ${ENV_NAME} public edge,PrivateZone=false" --output json)" || return
  local id
  id="$(jq -er '.HostedZone.Id | sub("^/hostedzone/";"")' <<<"$response")"
  aws route53 change-tags-for-resource --resource-type hostedzone --resource-id "$id" \
    --add-tags Key=project,Value=oxide Key=environment,Value="$ENV_NAME" Key=managed-by,Value=oxide >/dev/null
}

oxide::dns_provision() {
  oxide::dns_contract || return 2
  [ "$OXIDE_EDGE_ENABLED" = true ] || return 0
  local all_zones zones count
  all_zones="$(oxide::dns_all_exact_zones "$OXIDE_ZONE_NAME")" || return 1
  zones="$(jq -c '[.[] | select(.Config.PrivateZone == false)]' <<<"$all_zones")"
  count="$(jq 'length' <<<"$zones")"
  if [ "$count" -eq 0 ] && [ "$(jq 'length' <<<"$all_zones")" -gt 0 ]; then return 3
  elif [ "$count" -eq 0 ]; then oxide::dns_create_zone
  elif [ "$count" -ne 1 ]; then return 3
  fi

  # Refresh globals and current delegation state using the same read-only implementation.
  oxide::results_begin
  oxide::dns_check_into_results
  local delegation_status
  delegation_status="$(jq -r 'select(.id == "dns.delegation") | .status' "$OXIDE_RESULTS_FILE")"
  if [ "$OXIDE_DELEGATION_MODE" = same-account ] && [ "$delegation_status" = MISSING ]; then
    local parents parent_id change_file
    parents="$(oxide::dns_exact_zones "$OXIDE_PARENT_ZONE_NAME")" || { oxide::results_cleanup; return 1; }
    [ "$(jq 'length' <<<"$parents")" -eq 1 ] || { oxide::results_cleanup; return 3; }
    parent_id="$(jq -er '.[0].Id | sub("^/hostedzone/";"")' <<<"$parents")"
    change_file="$(mktemp "${TMPDIR:-/tmp}/oxide-dns-change.XXXXXX")"
    jq -n --arg name "$OXIDE_ZONE_NAME" --argjson ns "$OXIDE_ZONE_NAME_SERVERS" \
      '{Comment:"Create declared child-zone delegation",Changes:[{Action:"CREATE",ResourceRecordSet:{Name:$name,Type:"NS",TTL:300,ResourceRecords:[$ns[]|{Value:.}]}}]}' \
      >"$change_file"
    aws route53 change-resource-record-sets --hosted-zone-id "$parent_id" --change-batch "file://${change_file}" >/dev/null
    rm -f "$change_file"
  fi
  oxide::results_cleanup
}
