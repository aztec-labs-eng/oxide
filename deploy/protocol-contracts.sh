#!/usr/bin/env bash

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
L1_DIR="$REPO_ROOT/l1-contracts"
# shellcheck source=util/environment.sh
source "$SCRIPT_DIR/util/environment.sh"

[ -n "${ENV_NAME:-}" ] || { echo "ERROR: ENV_NAME is not set — run this through ./oxide, which requires --env." >&2; exit 1; }
MODE=deploy            # deploy | plan | verify-only
FORCE=false
AUTO_YES=false
VERIFY=true                 # --no-verify drops explorer verification (local-anvil mode)
RPC_OVERRIDE="${L1_RPC:-}"  # non-empty ⇒ broadcast against this RPC instead of the Secrets-Manager URL
export AWS_PAGER=""

die() { echo "ERROR: $*" >&2; exit 1; }

build_all() {
  "$L1_DIR/bootstrap.sh" deps
  "$REPO_ROOT/noir-projects/bootstrap.sh"
  "$L1_DIR/bootstrap.sh"
}

TOKEN_ADDRESS=""
PRICE_FEED=""
while [ $# -gt 0 ]; do
  case "$1" in
    --plan)          MODE=plan ;;
    --verify-only)   MODE=verify-only ;;
    --no-verify)     VERIFY=false ;;
    --force)         FORCE=true ;;
    --yes)           AUTO_YES=true ;;
    --token-address) TOKEN_ADDRESS="${2:-}"; shift ;;
    --price-feed)    PRICE_FEED="${2:-}"; shift ;;
    *)               die "unknown argument: $1 (see header for usage)" ;;
  esac
  shift
done

[ -z "$PRICE_FEED" ] || [[ "$PRICE_FEED" =~ ^0x[0-9a-fA-F]{40}$ ]] || die "--price-feed must be a 20-byte 0x address."
for t in aws forge cast jq yarn openssl; do
  command -v "$t" >/dev/null 2>&1 || die "$t not found on PATH."
done
[ -d "$L1_DIR" ] || die "l1-contracts dir not found: $L1_DIR"

ENV_JSON="$(oxide::environment_json "$ENV_NAME")" || die "invalid environment '${ENV_NAME}' in infra/environments.yaml."
ACCOUNT_ID="$(jq -er '.aws.account_id' <<<"$ENV_JSON")"
REGION="$(jq -er '.aws.region' <<<"$ENV_JSON")"
ENV_TIER="$(jq -er '.tier' <<<"$ENV_JSON")"
if [ "$ENV_TIER" = production ]; then
  DEPLOY_TOKEN=false
else
  DEPLOY_TOKEN=true
  [ -z "$TOKEN_ADDRESS" ] || die "--token-address is production-tier only; '$ENV_NAME' deploys its own TestERC20."
fi
if [ "$MODE" != "verify-only" ] && [ "$DEPLOY_TOKEN" = false ]; then
  [ -n "$TOKEN_ADDRESS" ] || die "--token-address 0x… is required on the production tier (the seeded bridge underlying, e.g. DAI)."
  [[ "$TOKEN_ADDRESS" =~ ^0x[0-9a-fA-F]{40}$ ]] || die "--token-address must be a 20-byte 0x address."
fi
export AWS_REGION="$REGION"

ACTUAL_ACCOUNT="$(aws sts get-caller-identity --query Account --output text 2>/dev/null)" \
  || die "no valid AWS credentials (set AWS_PROFILE / refresh your SSO session)."
[ "$ACTUAL_ACCOUNT" = "$ACCOUNT_ID" ] \
  || die "account guard: credentials are for ${ACTUAL_ACCOUNT}, but infra/environments.yaml puts ${ENV_NAME} in ${ACCOUNT_ID}."


L1="/oxide/${ENV_NAME}/l1"
TOKEN_PARAM="$L1/token-address"
LEGACY_TOKEN_PARAM="$L1/test-token-address"
CERT_PARAM="$L1/cert-manager"
VALIDATOR_PARAM="$L1/nitro-validator"
PRICE_FEED_PARAM="$L1/price-feed"
CHAINID_PARAM="$L1/chain-id"

DEPLOYER_KEY_ARN_PARAM="/oxide/${ENV_NAME}/keys/deployer/arn"
DEPLOYER_KEY_ADDR_PARAM="/oxide/${ENV_NAME}/keys/deployer/address"

KEY_SECRET="oxide/${ENV_NAME}/portal-deployer-key"
RPC_SECRET="oxide/${ENV_NAME}/l1-rpc-url"
ETHERSCAN_SECRET="oxide/${ENV_NAME}/etherscan-api-key"

TOKEN_CONTRACT="node_modules/@aztec/l1-artifacts/l1-contracts/src/mock/TestERC20.sol:TestERC20"
CERT_CONTRACT="src/core/lib/CertManager.sol:CertManager"
VALIDATOR_CONTRACT="src/core/lib/NitroValidator.sol:NitroValidator"


ssm_get() { aws ssm get-parameter --name "$1" --query Parameter.Value --output text 2>/dev/null || true; }
ssm_put() { aws ssm put-parameter --name "$1" --value "$2" --type String --overwrite >/dev/null; }
sm_get()  { aws secretsmanager get-secret-value --secret-id "$1" --query SecretString --output text; }

verify_one() {
  local addr="$1" contract="$2"
  echo "== Verify ${contract} @ ${addr} =="
  (cd "$L1_DIR" && forge verify-contract "$addr" "$contract" \
    --chain "$CHAIN_ID" --rpc-url l1 --guess-constructor-args --watch) \
    || echo "  WARNING: verification of ${contract} did not complete; re-run --verify-only."
}


T="$(ssm_get "$TOKEN_PARAM")"
[ -n "$T" ] || T="$(ssm_get "$LEGACY_TOKEN_PARAM")"
C="$(ssm_get "$CERT_PARAM")"
V="$(ssm_get "$VALIDATOR_PARAM")"
P="$(ssm_get "$PRICE_FEED_PARAM")"

present=0
for x in "$T" "$C" "$V" "$P"; do [ -n "$x" ] && present=$((present + 1)); done

cat <<EOF

oxide shared L1 deploy
  env      : ${ENV_NAME}
  account  : ${ACTUAL_ACCOUNT}
  region   : ${REGION}
  mode     : ${MODE}$( [ "$FORCE" = true ] && echo "  (--force)" )
  on-chain : ${present}/4 SSM handles already set

EOF


if [ "$MODE" = "verify-only" ]; then
  [ -n "$C" ] && [ -n "$V" ] || die "verify-only needs ${CERT_PARAM} + ${VALIDATOR_PARAM} set."

  echo "== Build (verification needs local artifacts) =="
  build_all

  L1_RPC_URL="$(sm_get "$RPC_SECRET")"; export L1_RPC_URL
  ETHERSCAN_API_KEY="$(sm_get "$ETHERSCAN_SECRET")"; export ETHERSCAN_API_KEY
  CHAIN_ID="$(cd "$L1_DIR" && cast chain-id --rpc-url l1)"

  if [ "$DEPLOY_TOKEN" = true ]; then
    [ -n "$T" ] || die "verify-only needs ${TOKEN_PARAM} set."
    verify_one "$T" "$TOKEN_CONTRACT"
  fi
  verify_one "$C" "$CERT_CONTRACT"
  verify_one "$V" "$VALIDATOR_CONTRACT"
  echo
  echo "verify-only complete for '${ENV_NAME}'."
  exit 0
fi


if [ "$present" -eq 4 ] && [ "$FORCE" != true ]; then
  cat <<EOF
All four shared L1 handles are already set — nothing to do.
  ${TOKEN_PARAM}       = ${T}
  ${CERT_PARAM}        = ${C}
  ${VALIDATOR_PARAM}   = ${V}
  ${PRICE_FEED_PARAM}  = ${P}

Re-deploy with --force, or re-verify source with --verify-only.
EOF
  exit 0
fi
if [ "$present" -ne 0 ] && [ "$present" -ne 4 ] && [ "$FORCE" != true ]; then
  die "partial state: ${present}/4 ${L1}/* handles set. Resolve by hand (clear the stale ones or pass --force); refusing to half-deploy."
fi


echo "== Build =="
build_all


if [ -n "$RPC_OVERRIDE" ]; then
  L1_RPC_URL="$RPC_OVERRIDE"; export L1_RPC_URL
  echo "RPC override: broadcasting against ${L1_RPC_URL} (not ${RPC_SECRET})."
else
  L1_RPC_URL="$(sm_get "$RPC_SECRET")"; export L1_RPC_URL
  [ -n "$L1_RPC_URL" ] || die "empty ${RPC_SECRET} — seed it with deploy/secrets.sh."
fi

if [ "$VERIFY" = true ]; then
  ETHERSCAN_API_KEY="$(sm_get "$ETHERSCAN_SECRET")"; export ETHERSCAN_API_KEY
  [ -n "$ETHERSCAN_API_KEY" ] || die "empty ${ETHERSCAN_SECRET} — seed it with deploy/secrets.sh."
fi


CHAIN_ID="$(cd "$L1_DIR" && cast chain-id --rpc-url l1)"
if [ -z "$RPC_OVERRIDE" ]; then
  EXPECTED_CHAIN_ID="$(ssm_get "$CHAINID_PARAM")"
  [ -n "$EXPECTED_CHAIN_ID" ] || die "missing ${CHAINID_PARAM} — re-apply the bootstrap."
  [ "$CHAIN_ID" = "$EXPECTED_CHAIN_ID" ] \
    || die "chain-id guard: RPC reports ${CHAIN_ID}, but ${CHAINID_PARAM}=${EXPECTED_CHAIN_ID}. Wrong RPC for ${ENV_NAME}."
fi


if [ -z "$PRICE_FEED" ]; then
  case "$CHAIN_ID" in
    1)        PRICE_FEED="0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419" ;;
    11155111) PRICE_FEED="0x694AA1769357215DE4FAC081bf1f309aDC325306" ;;
    *)        die "no built-in Chainlink ETH/USD feed for chain ${CHAIN_ID}; pass --price-feed 0x…" ;;
  esac
fi
if [ -z "$RPC_OVERRIDE" ]; then
  (cd "$L1_DIR" && cast call "$PRICE_FEED" 'latestRoundData()(uint80,int256,uint256,uint256,uint80)' --rpc-url l1 >/dev/null) \
    || die "price feed ${PRICE_FEED} does not answer latestRoundData() on chain ${CHAIN_ID}."
fi
echo "Price feed: ${PRICE_FEED}"


if [ "$DEPLOY_TOKEN" = false ]; then
  TOKEN_SYMBOL="$(cd "$L1_DIR" && cast call "$TOKEN_ADDRESS" 'symbol()(string)' --rpc-url l1)" \
    || die "--token-address ${TOKEN_ADDRESS} does not answer symbol() on chain ${CHAIN_ID}."
  TOKEN_DECIMALS="$(cd "$L1_DIR" && cast call "$TOKEN_ADDRESS" 'decimals()(uint8)' --rpc-url l1)" \
    || die "--token-address ${TOKEN_ADDRESS} does not answer decimals() on chain ${CHAIN_ID}."
  echo "Seeded token: ${TOKEN_ADDRESS} (symbol=${TOKEN_SYMBOL}, decimals=${TOKEN_DECIMALS})"
fi


WORKDIR="$(mktemp -d)"; chmod 700 "$WORKDIR"
trap 'rm -rf "$WORKDIR"' EXIT

KEY_ARN="$(ssm_get "$DEPLOYER_KEY_ARN_PARAM")"

if [ -n "$KEY_ARN" ]; then
  DEPLOYER_ADDR="$(ssm_get "$DEPLOYER_KEY_ADDR_PARAM")"
  [ -n "$DEPLOYER_ADDR" ] \
    || die "${DEPLOYER_KEY_ARN_PARAM} is set but ${DEPLOYER_KEY_ADDR_PARAM} is not — re-apply the 30-keys stack."
  export AWS_KMS_KEY_ID="$KEY_ARN"
  SIGNER_ARGS=(--aws)
  SIGNER_DESC="KMS (${KEY_ARN})"
else
  # The keystore fallback passes the raw key on cast's argv (visible in the process list), so it is
  # for throwaway local-anvil keys only; a real environment signs through its 30-keys KMS deployer.
  [ -n "$RPC_OVERRIDE" ] \
    || die "no KMS deployer at ${DEPLOYER_KEY_ARN_PARAM} — apply the 30-keys stack; the keystore fallback is L1_RPC (local anvil) only."
  DEPLOYER_KEY="$(sm_get "$KEY_SECRET")"
  [ -n "$DEPLOYER_KEY" ] || die "empty ${KEY_SECRET} — seed it with deploy/secrets.sh."

  KS_PW="$(openssl rand -hex 24)"
  printf '%s' "$KS_PW" > "$WORKDIR/pw"; chmod 600 "$WORKDIR/pw"
  CAST_UNSAFE_PASSWORD="$KS_PW" cast wallet import \
    --private-key "$DEPLOYER_KEY" --keystore-dir "$WORKDIR/ks" oxide-deployer >/dev/null
  unset DEPLOYER_KEY
  KS_FILE="$WORKDIR/ks/oxide-deployer"
  DEPLOYER_ADDR="$(cast wallet address --keystore "$KS_FILE" --password-file "$WORKDIR/pw")"
  SIGNER_ARGS=(--keystore "$KS_FILE" --password-file "$WORKDIR/pw")
  SIGNER_DESC="an ephemeral keystore"
fi


BAL="$(cd "$L1_DIR" && cast balance "$DEPLOYER_ADDR" --rpc-url l1)"
[ "$BAL" != "0" ] || die "deployer ${DEPLOYER_ADDR} has zero balance on chain ${CHAIN_ID}. Fund it (faucet for testnets)."

cat <<EOF
Ready to deploy.
  chain id : ${CHAIN_ID}
  deployer : ${DEPLOYER_ADDR}  (balance ${BAL} wei)
  signs by : ${SIGNER_DESC}
  verify   : $( [ "$VERIFY" = true ] && echo "yes (Etherscan V2)" || echo "no (--no-verify)" )
EOF


if [ "$MODE" = "plan" ]; then
  echo
  echo "== Simulation (fork ${CHAIN_ID}, no broadcast) =="
  (cd "$L1_DIR" && OXIDE_DEPLOY_TOKEN="$DEPLOY_TOKEN" forge script script/DeployOxide.s.sol:DeployOxide \
    --sig "deployVersionIndependentContracts()" --rpc-url l1 --sender "$DEPLOYER_ADDR")
  cat <<EOF

--plan: would broadcast, write these SSM handles, then submit explorer verification:
  ${TOKEN_PARAM}, ${CERT_PARAM}, ${VALIDATOR_PARAM}, ${PRICE_FEED_PARAM}
No transactions sent, no SSM writes.
EOF
  exit 0
fi


if [ "$AUTO_YES" != "true" ]; then
  echo
  read -r -p "Broadcast to account ${ACTUAL_ACCOUNT}, chain ${CHAIN_ID}? Type '${ENV_NAME}' to proceed: " reply
  [ "$reply" = "$ENV_NAME" ] || die "aborted (got '${reply}')."
fi


echo "== Broadcast =="
# --slow sends sequentially and waits per receipt: parallel receipt polling can burst past the RPC
# provider's rate limit and kill the run after the broadcast but before the SSM record is written.
(cd "$L1_DIR" && OXIDE_DEPLOY_TOKEN="$DEPLOY_TOKEN" forge script script/DeployOxide.s.sol:DeployOxide \
  --sig "deployVersionIndependentContracts()" \
  --rpc-url l1 "${SIGNER_ARGS[@]}" \
  --sender "$DEPLOYER_ADDR" --broadcast --slow)


RUN_LATEST="$L1_DIR/broadcast/DeployOxide.s.sol/${CHAIN_ID}/deployVersionIndependentContracts-latest.json"
[ -f "$RUN_LATEST" ] || die "broadcast record not found at ${RUN_LATEST}."

T=""; C=""; V=""
while IFS=$'\t' read -r name addr; do
  case "$name" in
    TestERC20)      T="$addr" ;;
    CertManager)    C="$addr" ;;
    NitroValidator) V="$addr" ;;
  esac
done < <(jq -r '.transactions[] | select(.transactionType=="CREATE") | [.contractName, .contractAddress] | @tsv' "$RUN_LATEST")

if [ "$DEPLOY_TOKEN" = false ]; then
  T="$TOKEN_ADDRESS"
fi

for pair in "token:$T" "CertManager:$C" "NitroValidator:$V"; do
  [ -n "${pair#*:}" ] || die "could not read ${pair%%:*} address from ${RUN_LATEST}."
done


echo "== Publish to SSM =="
ssm_put "$TOKEN_PARAM" "$T"
if [ "$DEPLOY_TOKEN" = true ]; then
  ssm_put "$LEGACY_TOKEN_PARAM" "$T"
fi
ssm_put "$CERT_PARAM" "$C"
ssm_put "$VALIDATOR_PARAM" "$V"
ssm_put "$PRICE_FEED_PARAM" "$PRICE_FEED"


if [ "$VERIFY" = true ]; then
  if [ "$DEPLOY_TOKEN" = true ]; then
    verify_one "$T" "$TOKEN_CONTRACT"
  fi
  verify_one "$C" "$CERT_CONTRACT"
  verify_one "$V" "$VALIDATOR_CONTRACT"
fi

cat <<EOF

Shared L1 deploy complete for '${ENV_NAME}'.
  ${TOKEN_PARAM}       = ${T}
  ${CERT_PARAM}        = ${C}
  ${VALIDATOR_PARAM}   = ${V}
  ${PRICE_FEED_PARAM}  = ${PRICE_FEED}

The per-version deploy in oxide now resolves these from SSM. If a verify call
flaked above, re-run with --verify-only. To seed TST for a smoke deposit, mint
from the deployer (TestERC20.mint).
EOF
