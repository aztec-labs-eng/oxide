#!/usr/bin/env bash
# `make up`: boot anvil, deploy the shared L1 contracts + the v4 rollup (Aztec 4.3.0 image), start the
# v4 sequencer + chain driver, run the v4 account smoke test, then deploy + register the v5 rollup
# (5.0.0 image) into the SAME registry. v5 ends REGISTERED-but-not-canonical: its node boots while v4
# stays the canonical rollup. `make upgrade` performs the governance cutover that makes v5 canonical
# (and v4 freezable). Idempotent from a clean state.
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

# --- anvil ---
if cast chain-id --rpc-url "$L1_RPC" >/dev/null 2>&1; then
  log "anvil already running on $L1_RPC"
else
  log "starting anvil on :$ANVIL_PORT"
  nohup anvil --host 0.0.0.0 --port "$ANVIL_PORT" --chain-id "$L1_CHAIN_ID" \
    --gas-limit 1000000000 --accounts 20 > "$STATE/anvil.log" 2>&1 &
  echo $! > "$STATE/anvil.pid"
  wait_anvil
fi

# --- deploy shared contracts + v4 rollup with the v4 image (node<->contract genesis match) ---
log "deploying shared L1 contracts + v4 rollup with $(img_for v4) (committee=$TARGET_COMMITTEE_SIZE, slot=$AZTEC_SLOT_DURATION)"
docker run --rm --add-host host.docker.internal:host-gateway \
  -e AZTEC_TARGET_COMMITTEE_SIZE="$TARGET_COMMITTEE_SIZE" \
  -e AZTEC_SLOT_DURATION="$AZTEC_SLOT_DURATION" \
  "$(img_for v4)" deploy-l1-contracts \
  --l1-rpc-urls "$L1_RPC_IN_CONTAINER" --l1-chain-id "$L1_CHAIN_ID" --private-key "$DEPLOYER_KEY" \
  --test-accounts --sponsored-fpc --json > "$STATE/deploy_v4.log" 2>&1 || { tail -30 "$STATE/deploy_v4.log"; die "v4 deploy failed"; }

DJSON="$(grep 'Deployed L1 contracts with L1 addresses:' "$STATE/deploy_v4.log" | sed 's/.*addresses: //')"
[[ -n "$DJSON" ]] || die "could not parse v4 deploy output"
echo '{}' > "$ADDR"
jset '.l1ChainId'         "$L1_CHAIN_ID"
jset '.registry'          "$(echo "$DJSON" | jq -r .registryAddress)"
jset '.governance'        "$(echo "$DJSON" | jq -r .governanceAddress)"
jset '.gse'               "$(echo "$DJSON" | jq -r .gseAddress)"
jset '.feeAsset'          "$(echo "$DJSON" | jq -r .feeAssetAddress)"
jset '.feeAssetHandler'   "$(echo "$DJSON" | jq -r .feeAssetHandlerAddress)"
jset '.feeJuicePortal'    "$(echo "$DJSON" | jq -r .feeJuicePortalAddress)"
jset '.rewardDistributor' "$(echo "$DJSON" | jq -r .rewardDistributorAddress)"
jset '.v4.rollup'         "$(echo "$DJSON" | jq -r .rollupAddress)"
jset '.v4.version'        "$(echo "$DJSON" | jq -r '.rollupVersion|tostring')"
jset '.v4.sponsoredFpc'   "$("$(cli_for v4)" get-canonical-sponsored-fpc-address 2>/dev/null | grep -oiE '0x[0-9a-f]{64}' | head -1)"
log "registry=$(jget '.registry')  v4 rollup=$(jget '.v4.rollup') (ver $(jget '.v4.version'))  v4 sponsoredFPC=$(jget '.v4.sponsoredFpc')"

# --- deploy v5 rollup into the SAME registry with the v5 image ---
# deploy-new-rollup deploys only the rollup contract; it does not register it. Deployed BEFORE the
# driver starts: the driver makes itself the sole anvil miner (automine off), and a forge broadcast
# against a non-automining anvil races on nonce/gas ("replacement transaction underpriced"). Running
# both rollup deploys under default automine avoids that.
log "deploying v5 rollup with $(img_for v5) against the existing registry $(jget '.registry')"
docker run --rm --add-host host.docker.internal:host-gateway \
  -e AZTEC_TARGET_COMMITTEE_SIZE="$TARGET_COMMITTEE_SIZE" \
  -e AZTEC_SLOT_DURATION="$AZTEC_SLOT_DURATION" \
  "$(img_for v5)" deploy-new-rollup \
  --registry-address "$(jget '.registry')" \
  --l1-rpc-urls "$L1_RPC_IN_CONTAINER" --l1-chain-id "$L1_CHAIN_ID" --private-key "$DEPLOYER_KEY" \
  --test-accounts --sponsored-fpc --json > "$STATE/deploy_v5.log" 2>&1 || { tail -30 "$STATE/deploy_v5.log"; die "v5 deploy failed"; }
V5="$(grep -oE '"rollupAddress": *"0x[0-9a-fA-F]+"' "$STATE/deploy_v5.log" | head -1 | grep -oE '0x[0-9a-fA-F]+')"
[[ -n "$V5" ]] || die "could not parse v5 rollup address"
jset '.v5.rollup'       "$V5"
jset '.v5.version'      "$(rollup_version "$V5")"
jset '.v5.sponsoredFpc' "$("$(cli_for v5)" get-canonical-sponsored-fpc-address 2>/dev/null | grep -oiE '0x[0-9a-f]{64}' | head -1)"

# --- chain driver (sole miner: L1 held LEAD_SEC ahead of wall + markAsProven per rollup) ---
# Start with v4 only. The driver is the sole anvil miner and runs its per-rollup work (markAsProven +
# Outbox settlement) inline each tick; pointing it at a rollup whose node is not yet serving makes that
# rollup's settleOutbox block the mining loop on a retrying RPC, starving v4 block production. So each
# node is added to the driver only after it is healthy.
"$ROOT/scripts/driver.sh" start "v4=$(jget '.v4.rollup')"

# --- v4 sequencer + account smoke ---
start_node v4
wait_node "$NODE_V4_PORT" node-v4
smoke v4

# --- register v5 + v5 sequencer + account smoke. The v5 node cannot start against an unregistered
# rollup (the registry returns "Rollup address is undefined"), so register v5 first. addRollup both
# registers v5 AND makes it canonical, so immediately reassert v4 as canonical: v5 stays registered (its
# node boots and resolves its own rollup), while v4 remains the canonical rollup until the `make upgrade`
# cutover. node-v4 keeps serving its own rollup regardless. Bring node-v5 up, then restart the driver to
# prove both rollups, so a fresh `make up` leaves BOTH nodes healthy and an unhealthy v5 fails loudly via
# its smoke instead of letting a downstream client wedge on connect-refused against :$NODE_V5_PORT. ---
register_rollup "$(jget '.v5.rollup')"
set_canonical_rollup "$(jget '.v4.rollup')"
start_node v5
wait_node "$NODE_V5_PORT" node-v5
"$ROOT/scripts/driver.sh" start "v4=$(jget '.v4.rollup')" "v5=$(jget '.v5.rollup')"
smoke v5

CANON="$(cast call "$(jget '.registry')" 'getCanonicalRollup()(address)' --rpc-url "$L1_RPC")"
[[ "${CANON,,}" == "$(jget '.v4.rollup' | tr 'A-Z' 'a-z')" ]] || die "expected v4 canonical after up, got $CANON"
log "================================================================"
log "UP complete."
log "  registry   : $(jget '.registry')"
log "  v4 rollup  : $(jget '.v4.rollup')  (ver $(jget '.v4.version'), node-v4 :$NODE_V4_PORT, CANONICAL)"
log "  v5 rollup  : $(jget '.v5.rollup')  (ver $(jget '.v5.version'), node-v5 :$NODE_V5_PORT, registered, not canonical)"
log "  canonical  : $CANON (v4)"
log "  v4 smoke   : PASSED"
log "  v5 smoke   : PASSED"
log "Both nodes serve JSON-RPC; v4 stays canonical (its portal is NOT yet freezable) until 'make upgrade'."
log "================================================================"
