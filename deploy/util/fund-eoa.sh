#!/usr/bin/env bash
#
# Fund an address on the env's L1 from a funder EOA — the step no walk can do, because the money comes
# from outside the estate. Testnet only: it holds a raw private key, which is why nothing else here does.
#
#   FUNDER_KEY=0x… deploy/util/fund-eoa.sh --env dev --to 0x…      --amount 0.05 [--top-up]
#   FUNDER_KEY=0x… deploy/util/fund-eoa.sh --env dev --role deployer --amount 0.05 [--top-up]
#   FUNDER_KEY=0x… deploy/util/fund-eoa.sh --env dev --to 0x…      --amount 100 --token 0x…
#
#     --to        recipient address
#     --role      recipient resolved from SSM instead: deployer, tee-registrar, resolver-deployer,
#                 resolver-record-owner, or relayer (needs --version)
#     --amount    whole ether, or whole tokens with --token (integers only there, so the scaling is exact)
#     --token     send this ERC20 instead of ether
#     --top-up    send only the shortfall to reach --amount, so a re-run on a funded address does nothing
#     --plan      report the balances and what would be sent; broadcast nothing
#
# Break-glass primitive only; normal environment funding is `oxide env fund`. The key briefly reaches the
# `cast wallet import` child argv, then lives in an ephemeral keystore under a 0600 temp dir.
#
# Environment overrides:
#   FUNDER_KEY  the funder's private key (required)
#   L1_RPC      L1 RPC URL, overriding the env's Secrets Manager one

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INFRA_DIR="$(cd "$SCRIPT_DIR/../../infra" && pwd)"
ENV_NAME=""
TO=""
ROLE=""
AMOUNT=""
TOKEN=""
VERSION=""
TOP_UP=false
PLAN=false
export AWS_PAGER=""

die() { echo "ERROR: $*" >&2; exit 1; }
usage() { sed -n '2,24p' "$0" | sed 's/^# \{0,1\}//'; }

while [ "$#" -gt 0 ]; do
  case "$1" in
    --env)     ENV_NAME="${2:-}"; shift ;;
    --to)      TO="${2:-}"; shift ;;
    --role)    ROLE="${2:-}"; shift ;;
    --amount)  AMOUNT="${2:-}"; shift ;;
    --token)   TOKEN="${2:-}"; shift ;;
    --version) VERSION="${2:-}"; shift ;;
    --top-up)  TOP_UP=true ;;
    --plan)    PLAN=true ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown argument: $1" ;;
  esac
  shift
done

[ -n "$ENV_NAME" ] || die "--env is required (one of: dev, staging)."
[ "$ENV_NAME" != prod ] || die "automatic production funding is forbidden; fund production externally."
[ -n "$AMOUNT" ] || die "--amount is required."
[ -n "$TO" ] || [ -n "$ROLE" ] || die "one of --to or --role is required."
[ -z "$TO" ] || [ -z "$ROLE" ] || die "--to and --role are alternatives."
[ -n "${FUNDER_KEY:-}" ] || die "FUNDER_KEY is unset. Export the funder's private key."
[[ "$FUNDER_KEY" =~ ^0x[0-9a-fA-F]{64}$ ]] || die "FUNDER_KEY must be a 32-byte 0x-prefixed hex key."
[ -z "$TOKEN" ] || [[ "$TOKEN" =~ ^0x[0-9a-fA-F]{40}$ ]] || die "--token must be a 20-byte 0x address."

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

ssm_get() { aws ssm get-parameter --name "$1" --query Parameter.Value --output text 2>/dev/null || true; }
sm_get() { aws secretsmanager get-secret-value --secret-id "$1" --query SecretString --output text; }

# The four KMS addresses and the relayer signer are published as plain parameters, so a role name is
# enough to find one. The relayer's is per version; the rest are per environment.
if [ -n "$ROLE" ]; then
  case "$ROLE" in
    deployer)              PARAM="/oxide/${ENV_NAME}/keys/deployer/address" ;;
    tee-registrar)         PARAM="/oxide/${ENV_NAME}/keys/tee-registrar/address" ;;
    resolver-deployer)     PARAM="/oxide/${ENV_NAME}/resolver/keys/deployer/address" ;;
    resolver-record-owner) PARAM="/oxide/${ENV_NAME}/resolver/keys/resolver-record-owner/address" ;;
    relayer)
      [ -n "$VERSION" ] || die "--role relayer needs --version (its signer is per release)."
      PARAM="/oxide/${ENV_NAME}/relayer/versions/${VERSION}/relayer-address"
      ;;
    *) die "unknown --role '${ROLE}' (deployer, tee-registrar, resolver-deployer, resolver-record-owner, relayer)." ;;
  esac
  TO="$(ssm_get "$PARAM")"
  [ -n "$TO" ] || die "${PARAM} is empty — apply the 30-keys stack (or seed the relayer) first."
  echo "Role ${ROLE} resolves to ${TO} (${PARAM})."
fi

[[ "$TO" =~ ^0x[0-9a-fA-F]{40}$ ]] || die "recipient must be a 20-byte 0x address (got '${TO}')."

L1_RPC_URL="${L1_RPC:-$(sm_get "oxide/${ENV_NAME}/l1-rpc-url")}"
[ -n "$L1_RPC_URL" ] || die "no L1 RPC URL — seed oxide/${ENV_NAME}/l1-rpc-url or set L1_RPC."
export ETH_RPC_URL="$L1_RPC_URL"
CHAIN_ID="$(cast chain-id)"

# The key exists in the import child's argv briefly, then only as a keystore file the trap removes.
WORKDIR="$(mktemp -d)"; chmod 700 "$WORKDIR"
trap 'rm -rf "$WORKDIR"' EXIT
KS_PW="$(openssl rand -hex 24)"
printf '%s' "$KS_PW" > "$WORKDIR/pw"; chmod 600 "$WORKDIR/pw"
CAST_UNSAFE_PASSWORD="$KS_PW" cast wallet import --private-key "$FUNDER_KEY" --keystore-dir "$WORKDIR/ks" funder >/dev/null
unset FUNDER_KEY
SIGNER=(--keystore "$WORKDIR/ks/funder" --password-file "$WORKDIR/pw")
FUNDER="$(cast wallet address "${SIGNER[@]}")"

if [ -n "$TOKEN" ]; then
  [[ "$AMOUNT" =~ ^[0-9]+$ ]] || die "--amount must be a whole number of tokens with --token (got '${AMOUNT}')."
  DECIMALS="$(cast call "$TOKEN" 'decimals() returns (uint8)')"
  SYMBOL="$(cast call "$TOKEN" 'symbol() returns (string)' | tr -d '"')"
  TARGET="${AMOUNT}$(printf '0%.0s' $(seq 1 "$DECIMALS"))"
  BALANCE="$(cast call "$TOKEN" 'balanceOf(address) returns (uint256)' "$TO" | awk '{print $1}')"
  FUNDER_BALANCE="$(cast call "$TOKEN" 'balanceOf(address) returns (uint256)' "$FUNDER" | awk '{print $1}')"
  UNIT="$SYMBOL"
else
  [[ "$AMOUNT" =~ ^[0-9]+(\.[0-9]+)?$ ]] || die "--amount must be a non-negative decimal (got '${AMOUNT}')."
  TARGET="$(cast to-wei "$AMOUNT" ether)"
  BALANCE="$(cast balance "$TO")"
  FUNDER_BALANCE="$(cast balance "$FUNDER")"
  UNIT="ETH"
fi

if [ "$TOP_UP" = true ]; then
  SEND="$(echo "if ($TARGET > $BALANCE) $TARGET - $BALANCE else 0" | bc)"
else
  SEND="$TARGET"
fi

cat <<EOF

fund-eoa
  chain     : ${CHAIN_ID}
  funder    : ${FUNDER}  (holds ${FUNDER_BALANCE})
  recipient : ${TO}  (holds ${BALANCE})
  asset     : ${TOKEN:-native ${UNIT}}
  mode      : $( [ "$TOP_UP" = true ] && echo "top up to ${TARGET}" || echo "send ${TARGET}" )
  will send : ${SEND}

EOF

if [ "$SEND" = "0" ]; then
  echo "Recipient already holds at least the target; nothing to send."
  exit 0
fi
[ "$(echo "$FUNDER_BALANCE >= $SEND" | bc)" = "1" ] \
  || die "funder ${FUNDER} holds ${FUNDER_BALANCE} but ${SEND} is needed."
if [ "$PLAN" = true ]; then
  echo "--plan: no broadcast."
  exit 0
fi

if [ -n "$TOKEN" ]; then
  RECEIPT="$(cast send "$TOKEN" 'transfer(address,uint256)' "$TO" "$SEND" "${SIGNER[@]}" --json)"
else
  RECEIPT="$(cast send "$TO" --value "$SEND" "${SIGNER[@]}" --json)"
fi
TX_HASH="$(jq -re '.transactionHash' <<<"$RECEIPT")" || die "broadcast returned no transactionHash."

if [ -n "$TOKEN" ]; then
  echo "Sent (tx ${TX_HASH}). ${TO} now holds $(cast call "$TOKEN" 'balanceOf(address) returns (uint256)' "$TO" | awk '{print $1}') ${UNIT}."
else
  echo "Sent (tx ${TX_HASH}). ${TO} now holds $(cast balance "$TO") wei."
fi
