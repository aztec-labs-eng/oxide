#!/usr/bin/env bash
#
# Deploy the shared, version-independent L1 contracts once per account and publish
# their addresses to SSM, where every oxide version's per-version deploy reads them:
#
#   /oxide/<deployment-env>/l1/token-address        bridge underlying (deployed TestERC20, or --token-address on prod)
#   /oxide/<deployment-env>/l1/test-token-address   legacy alias of token-address, still written on test deployment envs
#   /oxide/<deployment-env>/l1/cert-manager         CertManager     (AWS Nitro root)
#   /oxide/<deployment-env>/l1/nitro-validator      NitroValidator
#   /oxide/<deployment-env>/l1/price-feed           Chainlink ETH/USD feed (subsidy contracts input)
#   /oxide/<deployment-env>/l1/aztec-registry       Aztec Registry (NamePortal input; not deployed here)
#
# Like the bootstrap, this is a hand-run, run-once-and-rarely operation: it
# broadcasts real L1 transactions from the funded deployer EOA and verifies the
# deployed source on the block explorer. It is idempotent on the SSM handles
# above — re-running once they exist is a no-op unless you pass --force.
#
# Secret handling: the deployer key, the L1 RPC URL (carries a provider API key),
# and the Etherscan key all come from Secrets Manager. The RPC + Etherscan key are
# passed to forge via the environment (ETH_RPC_URL / ETHERSCAN_API_KEY), never
# argv. The deployer key is imported into an ephemeral, password-protected forge
# keystore under a 0600 temp dir (shredded on exit); it appears in a process's
# argv only for the sub-second `cast wallet import`, after which forge broadcasts
# from the keystore. Nothing sensitive lands in shell history or on durable disk.
#
# Usage:
#   scripts/shared-l1.sh --aztec-registry 0x… [--defi-network <name>] [--token-address 0x…] [--price-feed 0x…]
#                        [--plan] [--force] [--verify-only] [--no-verify] [--yes]
#
#     --aztec-registry the Aztec network's Registry contract, sanity-checked (getCanonicalRollup).
#                      Required on deploy/plan.
#     --defi-network   the DeFi contracts of the L1 network, l1-contracts/defi/<name>.json (for example
#                      mainnet or sepolia). Gives the ETH/USD feed and, on prod, the bridge underlying (DAI)
#     --price-feed     the ETH/USD feed; overrides the one of --defi-network. Required without
#                      --defi-network, e.g. a mock aggregator on a fresh local anvil
#     --token-address  existing ERC20 to publish as the bridge underlying, sanity-checked
#                      (symbol/decimals). Prod only; overrides the DAI of --defi-network, rejected elsewhere
#     --plan           dry run: report SSM state, build, run the guards + an in-memory
#                      simulation, print what would be written — no broadcast, no writes
#     --force          deploy even if the SSM handles already exist
#     --verify-only    re-submit explorer verification for the addresses already in SSM
#                      (recovery when a broadcast succeeded but a verify call flaked)
#     --no-verify      skip explorer source verification and its Etherscan-key requirement.
#                      Pair with the L1_RPC override for a local-anvil deploy: a dev chain
#                      has no block explorer to verify against and no Secrets-Manager RPC.
#     --yes            skip the typed confirmation before broadcasting
#
# Environment overrides:
#   DEPLOYMENT_ENV_NAME      env to deploy (selects bootstrap/deployment-envs/<deployment-env>.tfvars)  (default: dev)
#   AWS_PROFILE   AWS profile / SSO session                            (default: inherited)
#   L1_RPC        L1 RPC URL to broadcast against, overriding the Secrets-Manager URL. Set it
#                 (with --no-verify) to target a local anvil instead of the deployment env's real chain.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INFRA_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
L1_DIR="$REPO_ROOT/l1-contracts"
# shellcheck source=../../aztec-toolchain.sh
source "$REPO_ROOT/aztec-toolchain.sh"

DEPLOYMENT_ENV_NAME="${DEPLOYMENT_ENV_NAME:-dev}"
MODE=deploy            # deploy | plan | verify-only
FORCE=false
AUTO_YES=false
VERIFY=true                 # --no-verify drops explorer verification (local-anvil mode)
RPC_OVERRIDE="${L1_RPC:-}"  # non-empty ⇒ broadcast against this RPC instead of the Secrets-Manager URL
export AWS_PAGER=""

die() { echo "ERROR: $*" >&2; exit 1; }

# Build everything the deploy needs, in dependency order: shared-l1 deps provide bb (@aztec/bb.js),
# noir-projects writes the resolver_circuit vk, then shared-l1's generate turns that vk into
# ResolverVerifier.sol before the aztec-forge build. Mirrors the root bootstrap's build order; a bare
# l1-contracts build alone fails at generate when the noir vk has not been produced yet.
build_all() {
  "$L1_DIR/bootstrap.sh" deps
  "$REPO_ROOT/noir-projects/bootstrap.sh"
  "$L1_DIR/bootstrap.sh"
}

TOKEN_ADDRESS=""
PRICE_FEED=""
DEFI_NETWORK=""
AZTEC_REGISTRY=""
while [ $# -gt 0 ]; do
  case "$1" in
    --plan)          MODE=plan ;;
    --verify-only)   MODE=verify-only ;;
    --no-verify)     VERIFY=false ;;
    --force)         FORCE=true ;;
    --yes)           AUTO_YES=true ;;
    --token-address) TOKEN_ADDRESS="${2:-}"; shift ;;
    --defi-network)  DEFI_NETWORK="${2:-}"; shift ;;
    --price-feed)    PRICE_FEED="${2:-}"; shift ;;
    --aztec-registry) AZTEC_REGISTRY="${2:-}"; shift ;;
    *)               die "unknown argument: $1 (see header for usage)" ;;
  esac
  shift
done

# The DeFi network file gives the ETH/USD feed and the DAI that the 3pool settles in.
if [ -n "$DEFI_NETWORK" ]; then
  DEFI_FILE="$L1_DIR/defi/${DEFI_NETWORK}.json"
  [ -f "$DEFI_FILE" ] || die "--defi-network ${DEFI_NETWORK}: ${DEFI_FILE} does not exist."
  command -v jq >/dev/null 2>&1 || die "jq not found on PATH; --defi-network reads ${DEFI_FILE} with it."
  PRICE_FEED="${PRICE_FEED:-$(jq -r '.ethUsdFeed' "$DEFI_FILE")}"
fi

# prod binds to a seeded mainnet ERC20; every other deployment env deploys its own TestERC20.
if [ "$DEPLOYMENT_ENV_NAME" = "prod" ]; then
  [ -z "$DEFI_NETWORK" ] || TOKEN_ADDRESS="${TOKEN_ADDRESS:-$(jq -r '.tokens.dai' "$DEFI_FILE")}"
  DEPLOY_TOKEN=false
else
  DEPLOY_TOKEN=true
  [ -z "$TOKEN_ADDRESS" ] || die "--token-address is prod-only; '$DEPLOYMENT_ENV_NAME' deploys its own TestERC20."
fi
[ -z "$PRICE_FEED" ] || [[ "$PRICE_FEED" =~ ^0x[0-9a-fA-F]{40}$ ]] || die "--price-feed must be a 20-byte 0x address."
if [ "$MODE" != "verify-only" ]; then
  [ -n "$AZTEC_REGISTRY" ] || die "--aztec-registry 0x… is required (the Aztec network's Registry contract)."
  [[ "$AZTEC_REGISTRY" =~ ^0x[0-9a-fA-F]{40}$ ]] || die "--aztec-registry must be a 20-byte 0x address."
  if [ "$DEPLOY_TOKEN" = false ]; then
    [ -n "$TOKEN_ADDRESS" ] || die "--token-address 0x… or --defi-network is required on prod (the seeded bridge underlying, e.g. DAI)."
    [[ "$TOKEN_ADDRESS" =~ ^0x[0-9a-fA-F]{40}$ ]] || die "--token-address must be a 20-byte 0x address."
  fi
fi

TFVARS="$INFRA_DIR/bootstrap/deployment-envs/${DEPLOYMENT_ENV_NAME}.tfvars"

# Pull a scalar out of the tfvars file (handles `key = "value"`).
tfvar() {
  grep -E "^[[:space:]]*$1[[:space:]]*=" "$TFVARS" | head -1 \
    | sed -E "s/[[:space:]]+#.*\$//" \
    | sed -E "s/^[^=]*=[[:space:]]*\"?([^\"]*)\"?[[:space:]]*\$/\1/"
}

# ---------- Preflight ----------

for t in aws jq yarn openssl; do
  command -v "$t" >/dev/null 2>&1 || die "$t not found on PATH."
done
require_aztec_toolchain aztec-forge aztec-cast || exit 1
[ -f "$TFVARS" ]        || die "tfvars not found: $TFVARS (set DEPLOYMENT_ENV_NAME)."
[ -d "$L1_DIR" ] || die "l1-contracts dir not found: $L1_DIR"

ACCOUNT_ID="$(tfvar account_id)"
REGION="$(tfvar region)"
export AWS_REGION="$REGION"
[ -n "$ACCOUNT_ID" ] || die "could not read account_id from $TFVARS"

ACTUAL_ACCOUNT="$(aws sts get-caller-identity --query Account --output text 2>/dev/null)" \
  || die "no valid AWS credentials (set AWS_PROFILE / refresh your SSO session)."
[ "$ACTUAL_ACCOUNT" = "$ACCOUNT_ID" ] \
  || die "account guard: credentials are for ${ACTUAL_ACCOUNT}, but ${TFVARS} targets ${ACCOUNT_ID}."

# ---------- Names ----------

L1="/oxide/${DEPLOYMENT_ENV_NAME}/l1"
TOKEN_PARAM="$L1/token-address"
LEGACY_TOKEN_PARAM="$L1/test-token-address"
CERT_PARAM="$L1/cert-manager"
VALIDATOR_PARAM="$L1/nitro-validator"
PRICE_FEED_PARAM="$L1/price-feed"
AZTEC_REGISTRY_PARAM="$L1/aztec-registry"
CHAINID_PARAM="$L1/chain-id"

KEY_SECRET="oxide/${DEPLOYMENT_ENV_NAME}/portal-deployer-key"
RPC_SECRET="oxide/${DEPLOYMENT_ENV_NAME}/l1-rpc-url"
ETHERSCAN_SECRET="oxide/${DEPLOYMENT_ENV_NAME}/etherscan-api-key"

# Contract source ids (path:Name) for explorer verification.
TOKEN_CONTRACT="node_modules/@aztec/l1-artifacts/l1-contracts/src/mock/TestERC20.sol:TestERC20"
CERT_CONTRACT="src/core/lib/CertManager.sol:CertManager"
VALIDATOR_CONTRACT="src/core/lib/NitroValidator.sol:NitroValidator"

# ---------- AWS helpers ----------

ssm_get() { aws ssm get-parameter --name "$1" --query Parameter.Value --output text 2>/dev/null || true; }
ssm_put() { aws ssm put-parameter --name "$1" --value "$2" --type String --overwrite >/dev/null; }
sm_get()  { aws secretsmanager get-secret-value --secret-id "$1" --query SecretString --output text; }

# Submit explorer verification for one contract. Soft-fails with a warning: a flaky explorer must
# never abort the run (recover with --verify-only). Needs CHAIN_ID + ETHERSCAN_API_KEY set.
verify_one() {
  local addr="$1" contract="$2"
  echo "== Verify ${contract} @ ${addr} =="
  (cd "$L1_DIR" && aztec-forge verify-contract "$addr" "$contract" \
    --chain "$CHAIN_ID" --rpc-url l1 --guess-constructor-args --watch) \
    || echo "  WARNING: verification of ${contract} did not complete; re-run --verify-only."
}

# ---------- Read current SSM state ----------

T="$(ssm_get "$TOKEN_PARAM")"
[ -n "$T" ] || T="$(ssm_get "$LEGACY_TOKEN_PARAM")"
C="$(ssm_get "$CERT_PARAM")"
V="$(ssm_get "$VALIDATOR_PARAM")"
P="$(ssm_get "$PRICE_FEED_PARAM")"
R="$(ssm_get "$AZTEC_REGISTRY_PARAM")"

present=0
for x in "$T" "$C" "$V" "$P" "$R"; do [ -n "$x" ] && present=$((present + 1)); done

cat <<EOF

oxide shared L1 deploy
  env      : ${DEPLOYMENT_ENV_NAME}
  account  : ${ACTUAL_ACCOUNT}
  region   : ${REGION}
  mode     : ${MODE}$( [ "$FORCE" = true ] && echo "  (--force)" )
  on-chain : ${present}/5 SSM handles already set

EOF

# =============================================================================
#  verify-only
# =============================================================================

if [ "$MODE" = "verify-only" ]; then
  [ -n "$C" ] && [ -n "$V" ] || die "verify-only needs ${CERT_PARAM} + ${VALIDATOR_PARAM} set."

  echo "== Build (verification needs local artifacts) =="
  build_all

  L1_RPC_URL="$(sm_get "$RPC_SECRET")"; export L1_RPC_URL
  ETHERSCAN_API_KEY="$(sm_get "$ETHERSCAN_SECRET")"; export ETHERSCAN_API_KEY
  CHAIN_ID="$(cd "$L1_DIR" && aztec-cast chain-id --rpc-url l1)"

  # The token is only ours to verify when this script deployed it.
  if [ "$DEPLOY_TOKEN" = true ]; then
    [ -n "$T" ] || die "verify-only needs ${TOKEN_PARAM} set."
    verify_one "$T" "$TOKEN_CONTRACT"
  fi
  verify_one "$C" "$CERT_CONTRACT"
  verify_one "$V" "$VALIDATOR_CONTRACT"
  echo
  echo "verify-only complete for '${DEPLOYMENT_ENV_NAME}'."
  exit 0
fi

# =============================================================================
#  Idempotency gate (deploy / plan)
# =============================================================================

if [ "$present" -eq 5 ] && [ "$FORCE" != true ]; then
  cat <<EOF
All five shared L1 handles are already set — nothing to do.
  ${TOKEN_PARAM}       = ${T}
  ${CERT_PARAM}        = ${C}
  ${VALIDATOR_PARAM}   = ${V}
  ${PRICE_FEED_PARAM}  = ${P}
  ${AZTEC_REGISTRY_PARAM} = ${R}

Re-deploy with --force, or re-verify source with --verify-only.
EOF
  exit 0
fi
if [ "$present" -ne 0 ] && [ "$present" -ne 5 ] && [ "$FORCE" != true ]; then
  die "partial state: ${present}/5 ${L1}/* handles set. Resolve by hand (clear the stale ones or pass --force); refusing to half-deploy."
fi

# ---------- Build ----------

echo "== Build =="
build_all

# ---------- Fetch inputs (RPC + Etherscan via env; key handled below) ----------

# RPC: an explicit L1_RPC override (local-anvil mode) wins over the Secrets-Manager URL, which carries a
# provider API key and points at the deployment env's real chain. The foundry `l1` alias resolves L1_RPC_URL, so
# exporting it here is enough to redirect every `--rpc-url l1` below.
if [ -n "$RPC_OVERRIDE" ]; then
  L1_RPC_URL="$RPC_OVERRIDE"; export L1_RPC_URL
  echo "RPC override: broadcasting against ${L1_RPC_URL} (not ${RPC_SECRET})."
else
  L1_RPC_URL="$(sm_get "$RPC_SECRET")"; export L1_RPC_URL
  [ -n "$L1_RPC_URL" ] || die "empty ${RPC_SECRET} — seed it with scripts/seed-secrets.sh."
fi

# The Etherscan key is needed only to verify deployed source; --no-verify skips both the fetch and the
# requirement (a local anvil has no explorer).
if [ "$VERIFY" = true ]; then
  ETHERSCAN_API_KEY="$(sm_get "$ETHERSCAN_SECRET")"; export ETHERSCAN_API_KEY
  [ -n "$ETHERSCAN_API_KEY" ] || die "empty ${ETHERSCAN_SECRET} — seed it with scripts/seed-secrets.sh."
fi

# ---------- Chain-id guard ----------

# The guard pins the configured RPC to the deployment env's expected chain. An explicit L1_RPC override is a
# deliberate "point somewhere else" (local anvil), so the SSM chain-id guard does not apply there.
CHAIN_ID="$(cd "$L1_DIR" && aztec-cast chain-id --rpc-url l1)"
if [ -z "$RPC_OVERRIDE" ]; then
  EXPECTED_CHAIN_ID="$(ssm_get "$CHAINID_PARAM")"
  [ -n "$EXPECTED_CHAIN_ID" ] || die "missing ${CHAINID_PARAM} — re-apply the bootstrap."
  [ "$CHAIN_ID" = "$EXPECTED_CHAIN_ID" ] \
    || die "chain-id guard: RPC reports ${CHAIN_ID}, but ${CHAINID_PARAM}=${EXPECTED_CHAIN_ID}. Wrong RPC for ${DEPLOYMENT_ENV_NAME}."
fi

# ---------- Price feed ----------

# The feed comes from --price-feed or from the DeFi network file, never from the chain id.
[ -n "$PRICE_FEED" ] || die "no ETH/USD price feed: pass --defi-network <name> (l1-contracts/defi/<name>.json) or --price-feed 0x…"
# Catch misconfigured price feeds for the subsidy contracts.
if [ -z "$RPC_OVERRIDE" ]; then
  (cd "$L1_DIR" && aztec-cast call "$PRICE_FEED" 'latestRoundData()(uint80,int256,uint256,uint256,uint80)' --rpc-url l1 >/dev/null) \
    || die "price feed ${PRICE_FEED} does not answer latestRoundData() on chain ${CHAIN_ID}."
fi
echo "Price feed: ${PRICE_FEED}"

# ---------- Aztec registry sanity check ----------

# Catch a mistyped --aztec-registry: the address must answer as the Aztec Registry.
if [ -z "$RPC_OVERRIDE" ]; then
  (cd "$L1_DIR" && aztec-cast call "$AZTEC_REGISTRY" 'getCanonicalRollup()(address)' --rpc-url l1 >/dev/null) \
    || die "aztec registry ${AZTEC_REGISTRY} does not answer getCanonicalRollup() on chain ${CHAIN_ID}."
fi
echo "Aztec registry: ${AZTEC_REGISTRY}"

# ---------- Seeded-token sanity check (prod) ----------

# Catch a mistyped --token-address before anything is published: the address must answer as an ERC20.
if [ "$DEPLOY_TOKEN" = false ]; then
  TOKEN_SYMBOL="$(cd "$L1_DIR" && aztec-cast call "$TOKEN_ADDRESS" 'symbol()(string)' --rpc-url l1)" \
    || die "--token-address ${TOKEN_ADDRESS} does not answer symbol() on chain ${CHAIN_ID}."
  TOKEN_DECIMALS="$(cd "$L1_DIR" && aztec-cast call "$TOKEN_ADDRESS" 'decimals()(uint8)' --rpc-url l1)" \
    || die "--token-address ${TOKEN_ADDRESS} does not answer decimals() on chain ${CHAIN_ID}."
  echo "Seeded token: ${TOKEN_ADDRESS} (symbol=${TOKEN_SYMBOL}, decimals=${TOKEN_DECIMALS})"
fi

# ---------- Import deployer key into an ephemeral keystore ----------

WORKDIR="$(mktemp -d)"; chmod 700 "$WORKDIR"
trap 'rm -rf "$WORKDIR"' EXIT

DEPLOYER_KEY="$(sm_get "$KEY_SECRET")"
[ -n "$DEPLOYER_KEY" ] || die "empty ${KEY_SECRET} — seed it with scripts/seed-secrets.sh."

KS_PW="$(openssl rand -hex 24)"
printf '%s' "$KS_PW" > "$WORKDIR/pw"; chmod 600 "$WORKDIR/pw"
CAST_UNSAFE_PASSWORD="$KS_PW" aztec-cast wallet import \
  --private-key "$DEPLOYER_KEY" --keystore-dir "$WORKDIR/ks" oxide-deployer >/dev/null
unset DEPLOYER_KEY
KS_FILE="$WORKDIR/ks/oxide-deployer"
DEPLOYER_ADDR="$(aztec-cast wallet address --keystore "$KS_FILE" --password-file "$WORKDIR/pw")"

# ---------- Funding guard ----------

BAL="$(cd "$L1_DIR" && aztec-cast balance "$DEPLOYER_ADDR" --rpc-url l1)"
[ "$BAL" != "0" ] || die "deployer ${DEPLOYER_ADDR} has zero balance on chain ${CHAIN_ID}. Fund it (faucet for testnets)."

cat <<EOF
Ready to deploy.
  chain id : ${CHAIN_ID}
  deployer : ${DEPLOYER_ADDR}  (balance ${BAL} wei)
  verify   : $( [ "$VERIFY" = true ] && echo "yes (Etherscan V2)" || echo "no (--no-verify)" )
EOF

# ---------- Plan: simulate only, stop before broadcast ----------

if [ "$MODE" = "plan" ]; then
  echo
  echo "== Simulation (fork ${CHAIN_ID}, no broadcast) =="
  (cd "$L1_DIR" && OXIDE_DEPLOY_TOKEN="$DEPLOY_TOKEN" aztec-forge script script/DeployOxide.s.sol:DeployOxide \
    --sig "deployVersionIndependentContracts()" --rpc-url l1 --sender "$DEPLOYER_ADDR")
  cat <<EOF

--plan: would broadcast, write these SSM handles, then submit explorer verification:
  ${TOKEN_PARAM}, ${CERT_PARAM}, ${VALIDATOR_PARAM}, ${PRICE_FEED_PARAM}, ${AZTEC_REGISTRY_PARAM}
No transactions sent, no SSM writes.
EOF
  exit 0
fi

# ---------- Confirm ----------

if [ "$AUTO_YES" != "true" ]; then
  echo
  read -r -p "Broadcast to account ${ACTUAL_ACCOUNT}, chain ${CHAIN_ID}? Type '${DEPLOYMENT_ENV_NAME}' to proceed: " reply
  [ "$reply" = "$DEPLOYMENT_ENV_NAME" ] || die "aborted (got '${reply}')."
fi

# ---------- Broadcast ----------

# --sender pins msg.sender to the deployer EOA so the token owner/minter is a real,
# signable address (not forge's keyless default sender).
echo "== Broadcast =="
(cd "$L1_DIR" && OXIDE_DEPLOY_TOKEN="$DEPLOY_TOKEN" aztec-forge script script/DeployOxide.s.sol:DeployOxide \
  --sig "deployVersionIndependentContracts()" \
  --rpc-url l1 --keystore "$KS_FILE" --password-file "$WORKDIR/pw" \
  --sender "$DEPLOYER_ADDR" --broadcast)

# ---------- Capture deployed addresses from the broadcast record ----------

# forge names the record after the --sig entrypoint, not `run`.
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

# A seeded token never appears in the broadcast record — publish the checked --token-address.
if [ "$DEPLOY_TOKEN" = false ]; then
  T="$TOKEN_ADDRESS"
fi

for pair in "token:$T" "CertManager:$C" "NitroValidator:$V"; do
  [ -n "${pair#*:}" ] || die "could not read ${pair%%:*} address from ${RUN_LATEST}."
done

# ---------- Publish to SSM ----------

echo "== Publish to SSM =="
ssm_put "$TOKEN_PARAM" "$T"
if [ "$DEPLOY_TOKEN" = true ]; then
  # Legacy alias older tooling still reads.
  ssm_put "$LEGACY_TOKEN_PARAM" "$T"
fi
ssm_put "$CERT_PARAM" "$C"
ssm_put "$VALIDATOR_PARAM" "$V"
ssm_put "$PRICE_FEED_PARAM" "$PRICE_FEED"
ssm_put "$AZTEC_REGISTRY_PARAM" "$AZTEC_REGISTRY"

# ---------- Verify (after publish: a flaky explorer must not lose the SSM record) ----------

if [ "$VERIFY" = true ]; then
  if [ "$DEPLOY_TOKEN" = true ]; then
    verify_one "$T" "$TOKEN_CONTRACT"
  fi
  verify_one "$C" "$CERT_CONTRACT"
  verify_one "$V" "$VALIDATOR_CONTRACT"
fi

cat <<EOF

Shared L1 deploy complete for '${DEPLOYMENT_ENV_NAME}'.
  ${TOKEN_PARAM}       = ${T}
  ${CERT_PARAM}        = ${C}
  ${VALIDATOR_PARAM}   = ${V}
  ${PRICE_FEED_PARAM}  = ${PRICE_FEED}
  ${AZTEC_REGISTRY_PARAM} = ${AZTEC_REGISTRY}

The per-version deploy in oxide now resolves these from SSM. If a verify call
flaked above, re-run with --verify-only. To seed TST for a smoke deposit, mint
from the deployer (TestERC20.mint).
EOF
