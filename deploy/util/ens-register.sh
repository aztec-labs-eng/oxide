#!/usr/bin/env bash

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source-path=SCRIPTDIR
# shellcheck source=environment.sh
source "$SCRIPT_DIR/environment.sh"

readonly CHAIN_ID_SEPOLIA=11155111
readonly ETH_REGISTRAR=0xa88553f454b77203b0d036a05c894d555eaaa2cc
readonly ETH_REGISTRY=0xbdc85dd5b15d7ecb354cd7cb6f2c50b4f2c4f0e2
readonly MOCK_USDC=0x768f42455a2d082e23ceef7d51e5787c82d67a39
readonly ZERO_ADDRESS=0x0000000000000000000000000000000000000000
readonly ZERO_BYTES32=0x0000000000000000000000000000000000000000000000000000000000000000

ENV_NAME=""
ENV_FILE=""
LABEL=""
OWNER=""
YEARS=1
PLAN=false
YES=false
export AWS_PAGER=""

die() { echo "ERROR: $*" >&2; exit 1; }
lower() { printf '%s' "$1" | tr '[:upper:]' '[:lower:]'; }
usage() {
  cat <<'EOF'
Register a fresh ENSv2 .eth name on Sepolia directly to an Oxide resolver deployer.

Usage:
  deploy/util/ens-register.sh --env <env> --env-file <path> --label <label> [options]

Options:
  --owner <address>  Owner; defaults to the retained resolver-deployer KMS address.
  --years <number>   Registration duration in years (default: 1).
  --plan             Check availability, price, and balances without broadcasting.
  --yes              Broadcast without prompting.
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --env) ENV_NAME="${2:-}"; shift ;;
    --env-file) ENV_FILE="${2:-}"; shift ;;
    --label) LABEL="${2:-}"; shift ;;
    --owner) OWNER="${2:-}"; shift ;;
    --years) YEARS="${2:-}"; shift ;;
    --plan) PLAN=true ;;
    --yes) YES=true ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown argument: $1" ;;
  esac
  shift
done

[ -n "$ENV_NAME" ] || die "--env is required."
[ -n "$ENV_FILE" ] || die "--env-file is required."
[ -n "$LABEL" ] || die "--label is required without '.eth'."
[[ "$LABEL" =~ ^[a-z0-9-]{5,}$ ]] || die "--label must be 5+ lowercase letters, digits, or hyphens."
[[ "$YEARS" =~ ^[0-9]+$ ]] && [ "$YEARS" -ge 1 ] || die "--years must be positive."
[ -f "$ENV_FILE" ] && [ ! -L "$ENV_FILE" ] || die "--env-file must be a regular, non-symlink file."

for tool in aws cast jq bc openssl; do
  command -v "$tool" >/dev/null 2>&1 || die "$tool not found on PATH."
done

env_value() {
  local key="$1" value
  value="$(awk -v wanted="$key" '
    index($0, wanted "=") == 1 { print substr($0, length(wanted) + 2); found = 1; exit }
    END { if (!found) exit 1 }
  ' "$ENV_FILE")" || return 1
  if [[ "$value" =~ ^\'(.*)\'$ ]] || [[ "$value" =~ ^\"(.*)\"$ ]]; then
    value="${BASH_REMATCH[1]}"
  fi
  if printf '%s' "$value" | grep -q '[\\$`]'; then
    die "$key contains forbidden shell expansion syntax."
  fi
  printf '%s' "$value"
}

case "$(uname -s)" in
  Darwin)
    [ "$(stat -f '%u' "$ENV_FILE")" = "$(id -u)" ] || die "--env-file must be user-owned."
    [ "$((8#$(stat -f '%Lp' "$ENV_FILE") & 8#077))" -eq 0 ] || die "--env-file must be mode 600."
    ;;
  *)
    [ "$(stat -c '%u' "$ENV_FILE")" = "$(id -u)" ] || die "--env-file must be user-owned."
    [ "$((8#$(stat -c '%a' "$ENV_FILE") & 8#077))" -eq 0 ] || die "--env-file must be mode 600."
    ;;
esac

export AWS_PROFILE="${AWS_PROFILE:-$(env_value AWS_PROFILE)}"
ENV_JSON="$(oxide::environment_json "$ENV_NAME")" || die "unknown environment '${ENV_NAME}'."
ACCOUNT_ID="$(jq -er '.aws.account_id' <<<"$ENV_JSON")"
AWS_REGION="$(jq -er '.aws.region' <<<"$ENV_JSON")"
export AWS_REGION AWS_DEFAULT_REGION="$AWS_REGION"
[ "$(aws sts get-caller-identity --query Account --output text)" = "$ACCOUNT_ID" ] \
  || die "AWS account does not match '${ENV_NAME}'."

if [ -z "$OWNER" ]; then
  OWNER="$(aws ssm get-parameter --name "/oxide/${ENV_NAME}/resolver/keys/deployer/address" \
    --query Parameter.Value --output text)"
fi
[[ "$OWNER" =~ ^0x[0-9a-fA-F]{40}$ ]] || die "--owner must be a 20-byte address."
OWNER="$(cast to-check-sum-address "$OWNER")"

L1_RPC_URL="$(env_value OXIDE_SECRET_L1_RPC_URL)"
[ -n "$L1_RPC_URL" ] || die "OXIDE_SECRET_L1_RPC_URL is empty."
export ETH_RPC_URL="$L1_RPC_URL"
[ "$(cast chain-id)" = "$CHAIN_ID_SEPOLIA" ] || die "the configured RPC is not Sepolia."
[ "$(lower "$(cast call "$ETH_REGISTRAR" 'ETH_REGISTRY()(address)')")" = "$(lower "$ETH_REGISTRY")" ] \
  || die "ENSv2 registrar points at an unexpected registry."

NAME="${LABEL}.eth"
if [ "$(cast call "$ETH_REGISTRAR" 'isAvailable(string)(bool)' "$LABEL")" != true ]; then
  CURRENT_OWNER="$(cast call "$ETH_REGISTRY" 'findOwner(string)(address)' "$LABEL")"
  [ "$(lower "$CURRENT_OWNER")" = "$(lower "$OWNER")" ] \
    && { echo "${NAME} is already owned by ${OWNER}."; exit 0; }
  die "${NAME} is unavailable; current owner is ${CURRENT_OWNER}."
fi

DURATION=$((YEARS * 31536000))
read -r BASE PREMIUM < <(
  cast call "$ETH_REGISTRAR" 'getRegisterPrice(string,uint64,address)(uint256,uint256)' \
    "$LABEL" "$DURATION" "$MOCK_USDC" | awk '{print $1}' | xargs
)
PRICE="$(echo "$BASE + $PREMIUM" | bc)"
TARGET_USDC="$(echo "$PRICE + $PRICE / 10 + 1" | bc)"

FUNDER_KEY="$(env_value FUNDER_KEY)"
EXPECTED_FUNDER="$(env_value FUNDER_ADDRESS)"
[[ "$FUNDER_KEY" =~ ^0x[0-9a-fA-F]{64}$ ]] || die "FUNDER_KEY is invalid."

WORKDIR="$(mktemp -d)"
chmod 700 "$WORKDIR"
trap 'rm -rf "$WORKDIR"' EXIT
PASSWORD="$(openssl rand -hex 24)"
printf '%s' "$PASSWORD" > "$WORKDIR/password"
chmod 600 "$WORKDIR/password"
CAST_UNSAFE_PASSWORD="$PASSWORD" cast wallet import --private-key "$FUNDER_KEY" \
  --keystore-dir "$WORKDIR/keystore" funder >/dev/null
unset FUNDER_KEY
SIGNER=(--keystore "$WORKDIR/keystore/funder" --password-file "$WORKDIR/password")
FUNDER="$(cast wallet address "${SIGNER[@]}")"
[ "$(lower "$FUNDER")" = "$(lower "$EXPECTED_FUNDER")" ] \
  || die "FUNDER_KEY derives ${FUNDER}, not configured ${EXPECTED_FUNDER}."

ETH_BALANCE="$(cast balance "$FUNDER")"
USDC_BALANCE="$(cast call "$MOCK_USDC" 'balanceOf(address)(uint256)' "$FUNDER" | awk '{print $1}')"
MINT="$(echo "if ($TARGET_USDC > $USDC_BALANCE) $TARGET_USDC - $USDC_BALANCE else 0" | bc)"

cat <<EOF

ENSv2 Sepolia registration
  name:       ${NAME}
  owner:      ${OWNER}
  funder:     ${FUNDER}
  duration:   ${YEARS} year(s)
  price:      ${PRICE} MockUSDC base units
  mint:       ${MINT} free MockUSDC base units
  funder ETH: ${ETH_BALANCE} wei

EOF

[ "$ETH_BALANCE" != 0 ] || die "funder has no Sepolia ETH for gas."
[ "$PLAN" != true ] || { echo "--plan: no broadcasts."; exit 0; }
if [ "$YES" != true ]; then
  read -r -p "Type 'register ${NAME}' to broadcast: " CONFIRM
  [ "$CONFIRM" = "register ${NAME}" ] || die "confirmation failed; nothing broadcast."
fi

if [ "$MINT" != 0 ]; then
  echo "1/4 mint free MockUSDC"
  cast send "$MOCK_USDC" 'mint(address,uint256)' "$FUNDER" "$MINT" "${SIGNER[@]}" >/dev/null
else
  echo "1/4 MockUSDC balance is sufficient"
fi

echo "2/4 approve registrar"
cast send "$MOCK_USDC" 'approve(address,uint256)' "$ETH_REGISTRAR" "$TARGET_USDC" "${SIGNER[@]}" >/dev/null

SECRET="0x$(openssl rand -hex 32)"
COMMITMENT="$(cast call "$ETH_REGISTRAR" \
  'makeCommitment(string,address,bytes32,address,address,uint64,bytes32)(bytes32)' \
  "$LABEL" "$OWNER" "$SECRET" "$ZERO_ADDRESS" "$ZERO_ADDRESS" "$DURATION" "$ZERO_BYTES32")"
echo "3/4 commit ${COMMITMENT}"
cast send "$ETH_REGISTRAR" 'commit(bytes32)' "$COMMITMENT" "${SIGNER[@]}" >/dev/null
MIN_AGE="$(cast call "$ETH_REGISTRAR" 'MIN_COMMITMENT_AGE()(uint256)' | awk '{print $1}')"
echo "    waiting $((MIN_AGE + 5))s"
sleep "$((MIN_AGE + 5))"

echo "4/4 register ${NAME} directly to ${OWNER}"
cast send "$ETH_REGISTRAR" 'register(string,address,bytes32,address,address,uint64,address,bytes32)' \
  "$LABEL" "$OWNER" "$SECRET" "$ZERO_ADDRESS" "$ZERO_ADDRESS" "$DURATION" "$MOCK_USDC" "$ZERO_BYTES32" \
  "${SIGNER[@]}" >/dev/null

FINAL_OWNER="$(cast call "$ETH_REGISTRY" 'findOwner(string)(address)' "$LABEL")"
[ "$(lower "$FINAL_OWNER")" = "$(lower "$OWNER")" ] || die "registration owner is ${FINAL_OWNER}."

cat <<EOF

${NAME} is owned by ${OWNER}.

Use:
  ENS_DOMAIN=${NAME}
  ENS_REGISTRY=${ETH_REGISTRY}
  ENS_VERSION=v2
EOF
