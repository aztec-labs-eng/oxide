#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=./certificate.sh
source "$SCRIPT_DIR/certificate.sh"

[ "$#" -eq 3 ] || { echo "certificate resolver requires environment, primary name, and SAN JSON" >&2; exit 2; }
export ENV_NAME="$1"
oxide::certificate_contract
[ "$OXIDE_EDGE_ENABLED" = true ] || { jq -cn '{arn:""}'; exit 0; }
[ "$(oxide::normalize_fqdn "$2")" = "$(oxide::normalize_fqdn "$OXIDE_CERT_PRIMARY")" ] \
  && [ "$(jq -c 'map(ascii_downcase) | sort' <<<"$3")" = "$OXIDE_CERT_SANS" ] \
  || { echo "Terraform certificate inputs differ from infra/environments.yaml" >&2; exit 2; }
oxide::certificate_discover || { echo "cannot inspect the declared ACM certificate" >&2; exit 1; }

issued="$(jq -c '[.[] | select(.status == "ISSUED")]' <<<"$OXIDE_CERT_CANDIDATES")"
[ "$(jq 'length' <<<"$issued")" -eq 1 ] \
  || { echo "expected exactly one issued ACM certificate matching the declared primary name and SAN set" >&2; exit 3; }
jq -cn --arg arn "$(jq -er '.[0].arn' <<<"$issued")" '{arn:$arn}'
