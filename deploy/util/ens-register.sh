#!/usr/bin/env bash
#
# Buy a Sepolia `.eth` name and leave it owned by an address you name — the one input `oxide resolver
# apply` cannot produce for itself. Testnet only: it holds a raw funder key, like deploy/util/fund-eoa.sh.
#
#   FUNDER_KEY=0x… deploy/util/ens-register.sh --env dev --label oxide-dev --owner 0x… [--years 1]
#
#     --label   the second-level label, with no `.eth` (so `oxide-dev` buys `oxide-dev.eth`)
#     --owner   who holds the name afterwards, in the ENS registry — the resolver deployer's KMS address
#     --years   registration length (default 1)
#     --plan    report availability, price and what would be sent; broadcast nothing
#
# Three transactions from the funder: `commit`, `register` after the 60-second commitment age, then
# `unwrapETH2LD`, which is what moves the name out of the NameWrapper. That last one matters: a wrapped
# name is owned in the registry by the wrapper, and `ens` calls `setResolver` on the registry as the
# resolver deployer, so the name has to be a plain registry entry owned by that address.
#
# Idempotent: a name the owner already holds is reported and left alone.
#
# Environment overrides:
#   FUNDER_KEY  the funder's private key (required)
#   L1_RPC      L1 RPC URL, overriding the env's Secrets Manager one

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INFRA_DIR="$(cd "$SCRIPT_DIR/../../infra" && pwd)"

# Sepolia ENS. The controller answers `nameWrapper()` with the wrapper below and the wrapper answers
# `ens()` with the registry, so the three are consistent by construction rather than by copying.
readonly SEPOLIA_CHAIN_ID=11155111
readonly ENS_REGISTRY=0x00000000000C2E074eC69A0dFb2997BA6C7d2e1e
readonly ENS_CONTROLLER=0xFED6a969AaA60E4961FCD3EBF1A2e8913ac65B72
readonly ENS_NAME_WRAPPER=0x0635513f179D50A207757E05759CbD106d7dFcE8
readonly ZERO=0x0000000000000000000000000000000000000000

ENV_NAME=""
LABEL=""
OWNER=""
YEARS=1
PLAN=false
export AWS_PAGER=""

die() { echo "ERROR: $*" >&2; exit 1; }
usage() { sed -n '2,22p' "$0" | sed 's/^# \{0,1\}//'; }
# Address comparison is case-insensitive; bash 3.2 has no ${var,,}.
lower() { printf '%s' "$1" | tr '[:upper:]' '[:lower:]'; }

while [ "$#" -gt 0 ]; do
  case "$1" in
    --env)     ENV_NAME="${2:-}"; shift ;;
    --label)   LABEL="${2:-}"; shift ;;
    --owner)   OWNER="${2:-}"; shift ;;
    --years)   YEARS="${2:-}"; shift ;;
    --plan)    PLAN=true ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown argument: $1" ;;
  esac
  shift
done

[ -n "$ENV_NAME" ] || die "--env is required (one of: dev, staging, prod)."
[ -n "$LABEL" ] || die "--label is required (the label alone, with no '.eth')."
[ -n "$OWNER" ] || die "--owner is required."
[[ "$LABEL" =~ ^[a-z0-9-]{3,}$ ]] || die "--label must be 3+ lowercase letters, digits or hyphens (got '${LABEL}')."
[[ "$LABEL" != *.* ]] || die "--label takes the label alone; '${LABEL}' looks like a full name."
[[ "$OWNER" =~ ^0x[0-9a-fA-F]{40}$ ]] || die "--owner must be a 20-byte 0x address."
[[ "$YEARS" =~ ^[0-9]+$ ]] && [ "$YEARS" -ge 1 ] || die "--years must be a positive integer."
[ -n "${FUNDER_KEY:-}" ] || die "FUNDER_KEY is unset. Export the funder's private key."
[[ "$FUNDER_KEY" =~ ^0x[0-9a-fA-F]{64}$ ]] || die "FUNDER_KEY must be a 32-byte 0x-prefixed hex key."

for tool in aws cast jq bc openssl; do
  command -v "$tool" >/dev/null 2>&1 || die "$tool not found on PATH."
done

ENVS_JSON="$INFRA_DIR/oxide/envs.json"
ACCOUNT_ID="$(jq -re --arg e "$ENV_NAME" '.[$e].account_id' "$ENVS_JSON")" \
  || die "no account_id for '${ENV_NAME}' in ${ENVS_JSON}."
AWS_REGION="$(jq -re --arg e "$ENV_NAME" '.[$e].region' "$ENVS_JSON")" || die "no region for '${ENV_NAME}'."
export AWS_REGION
ACTUAL_ACCOUNT="$(aws sts get-caller-identity --query Account --output text 2>/dev/null)" \
  || die "no valid AWS credentials (set AWS_PROFILE / refresh your SSO session)."
[ "$ACTUAL_ACCOUNT" = "$ACCOUNT_ID" ] \
  || die "account guard: credentials are for ${ACTUAL_ACCOUNT}, but ${ENVS_JSON} puts ${ENV_NAME} in ${ACCOUNT_ID}."

sm_get() { aws secretsmanager get-secret-value --secret-id "$1" --query SecretString --output text; }

L1_RPC_URL="${L1_RPC:-$(sm_get "oxide/${ENV_NAME}/l1-rpc-url")}"
[ -n "$L1_RPC_URL" ] || die "no L1 RPC URL — seed oxide/${ENV_NAME}/l1-rpc-url or set L1_RPC."
export ETH_RPC_URL="$L1_RPC_URL"

CHAIN_ID="$(cast chain-id)"
[ "$CHAIN_ID" = "$SEPOLIA_CHAIN_ID" ] \
  || die "the controller addresses below are Sepolia's; this RPC is chain ${CHAIN_ID}."

NAME="${LABEL}.eth"
NODE="$(cast namehash "$NAME")"
LABELHASH="$(cast keccak "$LABEL")"
DURATION=$((YEARS * 31536000))

CURRENT_OWNER="$(cast call "$ENS_REGISTRY" 'owner(bytes32) returns (address)' "$NODE")"
if [ "$(lower "$CURRENT_OWNER")" = "$(lower "$OWNER")" ]; then
  echo "${NAME} is already owned by ${OWNER} in the registry. Nothing to do."
  echo
  echo "Record it with: oxide resolver seed --env ${ENV_NAME} --ens-domain ${NAME} --ens-registry ${ENS_REGISTRY}"
  exit 0
fi
[ "$CURRENT_OWNER" = "$ZERO" ] || [ "$(lower "$CURRENT_OWNER")" = "$(lower "$ENS_NAME_WRAPPER")" ] \
  || die "${NAME} is owned by ${CURRENT_OWNER}, which is neither the wrapper nor ${OWNER}. Pick another label."

AVAILABLE="$(cast call "$ENS_CONTROLLER" 'available(string) returns (bool)' "$LABEL")"
[ "$AVAILABLE" = "true" ] || die "${NAME} is not available on Sepolia. Pick another label."

# rentPrice answers (base, premium); the sum is the minimum and the register call keeps any excess.
PRICE_BASE="$(cast call "$ENS_CONTROLLER" 'rentPrice(string,uint256) returns (uint256,uint256)' "$LABEL" "$DURATION" \
  | sed -n 1p | awk '{print $1}')"
PRICE_PREMIUM="$(cast call "$ENS_CONTROLLER" 'rentPrice(string,uint256) returns (uint256,uint256)' "$LABEL" "$DURATION" \
  | sed -n 2p | awk '{print $1}')"
PRICE="$(echo "$PRICE_BASE + $PRICE_PREMIUM" | bc)"
# The oracle moves between the quote and the register, so the call carries a tenth more and is refunded.
VALUE="$(echo "$PRICE + $PRICE / 10" | bc)"

WORKDIR="$(mktemp -d)"; chmod 700 "$WORKDIR"
trap 'rm -rf "$WORKDIR"' EXIT
KS_PW="$(openssl rand -hex 24)"
printf '%s' "$KS_PW" > "$WORKDIR/pw"; chmod 600 "$WORKDIR/pw"
CAST_UNSAFE_PASSWORD="$KS_PW" cast wallet import --private-key "$FUNDER_KEY" --keystore-dir "$WORKDIR/ks" funder >/dev/null
unset FUNDER_KEY
SIGNER=(--keystore "$WORKDIR/ks/funder" --password-file "$WORKDIR/pw")
FUNDER="$(cast wallet address "${SIGNER[@]}")"
FUNDER_BALANCE="$(cast balance "$FUNDER")"

cat <<EOF

ens-register
  chain     : ${CHAIN_ID} (Sepolia)
  name      : ${NAME}  (node ${NODE})
  years     : ${YEARS}
  price     : ${PRICE} wei, sending ${VALUE}
  funder    : ${FUNDER}  (holds ${FUNDER_BALANCE} wei)
  ends up   : registered to the funder, then unwrapped to ${OWNER}

EOF

[ "$(echo "$FUNDER_BALANCE > $VALUE" | bc)" = "1" ] \
  || die "funder ${FUNDER} holds ${FUNDER_BALANCE} wei, which does not cover ${VALUE} plus gas."
if [ "$PLAN" = true ]; then
  echo "--plan: no broadcast."
  exit 0
fi

# The commitment binds every register argument, so the two calls share these exactly. The owner is the
# funder because the unwrap that follows has to be sent by whoever holds the wrapped name.
SECRET="0x$(openssl rand -hex 32)"
COMMITMENT="$(cast call "$ENS_CONTROLLER" \
  'makeCommitment(string,address,uint256,bytes32,address,bytes[],bool,uint16) returns (bytes32)' \
  "$LABEL" "$FUNDER" "$DURATION" "$SECRET" "$ZERO" '[]' false 0)"

echo "1/3 commit ${COMMITMENT}"
cast send "$ENS_CONTROLLER" 'commit(bytes32)' "$COMMITMENT" "${SIGNER[@]}" >/dev/null

MIN_AGE="$(cast call "$ENS_CONTROLLER" 'minCommitmentAge() returns (uint256)' | awk '{print $1}')"
WAIT=$((MIN_AGE + 5))
echo "    waiting ${WAIT}s for the commitment to age"
sleep "$WAIT"

echo "2/3 register ${NAME} for ${YEARS}y"
cast send "$ENS_CONTROLLER" \
  'register(string,address,uint256,bytes32,address,bytes[],bool,uint16)' \
  "$LABEL" "$FUNDER" "$DURATION" "$SECRET" "$ZERO" '[]' false 0 \
  --value "$VALUE" "${SIGNER[@]}" >/dev/null

echo "3/3 unwrap to ${OWNER}"
cast send "$ENS_NAME_WRAPPER" 'unwrapETH2LD(bytes32,address,address)' "$LABELHASH" "$OWNER" "$OWNER" \
  "${SIGNER[@]}" >/dev/null

FINAL_OWNER="$(cast call "$ENS_REGISTRY" 'owner(bytes32) returns (address)' "$NODE")"
[ "$(lower "$FINAL_OWNER")" = "$(lower "$OWNER")" ] \
  || die "registry owner of ${NAME} is ${FINAL_OWNER}, not ${OWNER}. The unwrap did not take."

cat <<EOF

${NAME} is registered and owned by ${OWNER} in the ENS registry.

Record it, then set the resolver with:
  oxide resolver seed --env ${ENV_NAME} --ens-domain ${NAME} --ens-registry ${ENS_REGISTRY}
  oxide resolver apply --env ${ENV_NAME}
EOF
