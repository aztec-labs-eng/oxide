#!/usr/bin/env bash
set -euo pipefail

_OXIDE_CERTIFICATE_LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=./environment.sh
source "$_OXIDE_CERTIFICATE_LIB_DIR/environment.sh"
# shellcheck source=./prerequisite-results.sh
source "$_OXIDE_CERTIFICATE_LIB_DIR/prerequisite-results.sh"
# shellcheck source=./dns.sh
source "$_OXIDE_CERTIFICATE_LIB_DIR/dns.sh"

oxide::certificate_contract() {
  OXIDE_ENV_JSON="$(oxide::environment_json "$ENV_NAME")" || return 2
  OXIDE_ACCOUNT_ID="$(jq -er '.aws.account_id' <<<"$OXIDE_ENV_JSON")"
  OXIDE_EDGE_ENABLED="$(jq -r '.public_edge.enabled' <<<"$OXIDE_ENV_JSON")"
  if [ "$OXIDE_EDGE_ENABLED" = true ]; then
    OXIDE_ZONE_NAME="$(jq -er '.public_edge.zone_name' <<<"$OXIDE_ENV_JSON")"
    OXIDE_CERT_REGION="$(jq -er '.public_edge.certificate.region' <<<"$OXIDE_ENV_JSON")"
    OXIDE_CERT_PRIMARY="$(jq -er '.public_edge.certificate.primary_domain' <<<"$OXIDE_ENV_JSON")"
    OXIDE_CERT_SANS="$(jq -c '.public_edge.certificate.subject_alternative_names | map(ascii_downcase) | sort' <<<"$OXIDE_ENV_JSON")"
  fi
}

oxide::certificate_discover() {
  local listed summary arn described domain sans status candidates='[]'
  listed="$(aws acm list-certificates --region "$OXIDE_CERT_REGION" \
    --certificate-statuses ISSUED PENDING_VALIDATION --output json 2>&1)" || {
    OXIDE_CERT_ERROR="$listed"
    return 1
  }
  while IFS= read -r summary; do
    arn="$(jq -er '.CertificateArn' <<<"$summary")"
    case "$arn" in "arn:aws:acm:${OXIDE_CERT_REGION}:${OXIDE_ACCOUNT_ID}:certificate/"*) ;; *) continue ;; esac
    described="$(aws acm describe-certificate --region "$OXIDE_CERT_REGION" --certificate-arn "$arn" --output json 2>&1)" || {
      OXIDE_CERT_ERROR="$described"
      return 1
    }
    domain="$(jq -r '.Certificate.DomainName | ascii_downcase' <<<"$described")"
    [ "$domain" = "$(oxide::normalize_fqdn "$OXIDE_CERT_PRIMARY")" ] || continue
    sans="$(jq -c --arg primary "$domain" '[.Certificate.SubjectAlternativeNames[]? | ascii_downcase | select(. != $primary)] | unique | sort' <<<"$described")"
    [ "$sans" = "$OXIDE_CERT_SANS" ] || continue
    status="$(jq -er '.Certificate.Status' <<<"$described")"
    candidates="$(jq -c --arg arn "$arn" --arg status "$status" '. + [{arn:$arn,status:$status}]' <<<"$candidates")"
  done < <(jq -c '.CertificateSummaryList[]?' <<<"$listed")
  OXIDE_CERT_CANDIDATES="$candidates"
}

oxide::certificate_check_into_results() {
  oxide::certificate_contract || { oxide::result certificate.contract MISMATCH "invalid certificate contract"; return; }
  if [ "$OXIDE_EDGE_ENABLED" != true ]; then
    oxide::result certificate.acm OK "public edge is explicitly disabled"
    return
  fi
  if ! oxide::certificate_discover; then
    oxide::result certificate.acm "$(oxide::aws_failure_status "$OXIDE_CERT_ERROR")" "cannot inspect ACM certificates in ${OXIDE_CERT_REGION}"
    return
  fi
  local count issued pending arn
  count="$(jq 'length' <<<"$OXIDE_CERT_CANDIDATES")"
  if [ "$count" -eq 0 ]; then
    oxide::result certificate.acm MISSING "no exact certificate matches primary name and SAN set"
    return
  fi
  if [ "$count" -ne 1 ]; then
    oxide::result certificate.acm MISMATCH "${count} exact certificate candidates exist; refusing to choose"
    return
  fi
  issued="$(jq '[.[] | select(.status == "ISSUED")] | length' <<<"$OXIDE_CERT_CANDIDATES")"
  pending="$(jq '[.[] | select(.status == "PENDING_VALIDATION")] | length' <<<"$OXIDE_CERT_CANDIDATES")"
  arn="$(jq -r '.[0].arn' <<<"$OXIDE_CERT_CANDIDATES")"
  if [ "$issued" -eq 1 ]; then
    oxide::result certificate.acm OK "$arn"
  elif [ "$pending" -eq 1 ]; then
    oxide::result certificate.acm PENDING "DNS validation is pending for $arn" "./oxide prerequisites provision --env ${ENV_NAME} --only certificate"
  else
    oxide::result certificate.acm MISMATCH "matching certificate has an unsupported state"
  fi
}

oxide::certificate_request() {
  local token response checksum
  checksum="$(printf '%s\n%s\n' "$OXIDE_CERT_PRIMARY" "$OXIDE_CERT_SANS" | cksum | cut -d' ' -f1)"
  token="$(printf 'oxide%s%s%s' "$OXIDE_ACCOUNT_ID" "$ENV_NAME" "$checksum" | tr -cd 'A-Za-z0-9' | cut -c1-32)"
  local args=(acm request-certificate --region "$OXIDE_CERT_REGION" --domain-name "$OXIDE_CERT_PRIMARY" --validation-method DNS --idempotency-token "$token" --options "CertificateTransparencyLoggingPreference=ENABLED" --tags "Key=project,Value=oxide" "Key=environment,Value=$ENV_NAME" --output json)
  if [ "$(jq 'length' <<<"$OXIDE_CERT_SANS")" -gt 0 ]; then
    local san
    args+=(--subject-alternative-names)
    while IFS= read -r san; do args+=("$san"); done < <(jq -r '.[]' <<<"$OXIDE_CERT_SANS")
  fi
  response="$(aws "${args[@]}")" || return
  jq -er '.CertificateArn' <<<"$response"
}

oxide::certificate_validation_records() {
  local arn="$1" described attempt
  for attempt in 1 2 3 4 5; do
    described="$(aws acm describe-certificate --region "$OXIDE_CERT_REGION" --certificate-arn "$arn" --output json)" || return
    if jq -e '[.Certificate.DomainValidationOptions[]? | select(.ResourceRecord != null)] | length > 0' <<<"$described" >/dev/null; then
      jq -c '[.Certificate.DomainValidationOptions[] | select(.ResourceRecord != null) | .ResourceRecord] | unique_by([.Name,.Type,.Value])' <<<"$described"
      return
    fi
    [ "$attempt" -eq 5 ] || sleep 2
  done
  printf '[]'
}

oxide::certificate_create_validation_records() {
  local arn="$1" zones zone_id records existing record name type value found change_file
  zones="$(oxide::dns_exact_zones "$OXIDE_ZONE_NAME")" || return 1
  [ "$(jq 'length' <<<"$zones")" -eq 1 ] || return 3
  zone_id="$(jq -er '.[0].Id | sub("^/hostedzone/";"")' <<<"$zones")"
  records="$(oxide::certificate_validation_records "$arn")" || return 1
  [ "$(jq 'length' <<<"$records")" -gt 0 ] || return 3
  existing="$(aws route53 list-resource-record-sets --hosted-zone-id "$zone_id" --output json)" || return
  while IFS= read -r record; do
    name="$(jq -er '.Name' <<<"$record")"; type="$(jq -er '.Type' <<<"$record")"; value="$(jq -er '.Value' <<<"$record")"
    found="$(jq -c --arg name "$name" --arg type "$type" '[.ResourceRecordSets[] | select((.Name | ascii_downcase) == ($name | ascii_downcase) and .Type == $type)]' <<<"$existing")"
    if [ "$(jq 'length' <<<"$found")" -gt 0 ]; then
      jq -e --arg value "$value" 'length == 1 and .[0].ResourceRecords == [{Value:$value}]' <<<"$found" >/dev/null || return 3
      continue
    fi
    change_file="$(mktemp "${TMPDIR:-/tmp}/oxide-cert-dns.XXXXXX")"
    jq -n --arg name "$name" --arg type "$type" --arg value "$value" \
      '{Comment:"Create ACM validation record",Changes:[{Action:"CREATE",ResourceRecordSet:{Name:$name,Type:$type,TTL:60,ResourceRecords:[{Value:$value}]}}]}' \
      >"$change_file"
    aws route53 change-resource-record-sets --hosted-zone-id "$zone_id" --change-batch "file://${change_file}" >/dev/null
    rm -f "$change_file"
  done < <(jq -c '.[]' <<<"$records")
}

oxide::certificate_provision() {
  oxide::certificate_contract || return 2
  [ "$OXIDE_EDGE_ENABLED" = true ] || return 0
  oxide::certificate_discover || return 1
  local count arn status elapsed=0 timeout="${OXIDE_CERTIFICATE_WAIT_SECONDS:-600}" interval="${OXIDE_CERTIFICATE_POLL_SECONDS:-15}"
  case "$timeout:$interval" in *[!0-9:]*|*:) return 2 ;; esac
  [ "$interval" -gt 0 ] || return 2
  count="$(jq 'length' <<<"$OXIDE_CERT_CANDIDATES")"
  [ "$count" -le 1 ] || return 3
  if [ "$count" -eq 0 ]; then arn="$(oxide::certificate_request)" || return; else arn="$(jq -r '.[0].arn' <<<"$OXIDE_CERT_CANDIDATES")"; fi
  oxide::certificate_create_validation_records "$arn" || return
  while [ "$elapsed" -lt "$timeout" ]; do
    status="$(aws acm describe-certificate --region "$OXIDE_CERT_REGION" --certificate-arn "$arn" --query Certificate.Status --output text)" || return
    [ "$status" = ISSUED ] && return 0
    echo "certificate ${arn}: ${status}; waiting for DNS validation (${elapsed}/${timeout}s)" >&2
    sleep "$interval"
    elapsed=$((elapsed + interval))
  done
  return 3
}
