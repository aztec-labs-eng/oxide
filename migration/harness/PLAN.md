# Migration Test Infra — Plan

> **STATUS: implemented & validated.** The full flow runs reproducibly via `make up` + `make upgrade`
> (v4 smoke + cutover + v5 smoke — real account creation funded by bridged fee juice on both rollups).
> **`README.md` is the source of truth** for how it actually works; this file keeps the original plan
> and the research behind it. Notable things discovered during implementation:
> - **A chain driver is required and load-bearing.** A standalone `aztec start` sequencer uses the wall
>   clock and submits each propose `ethereumSlotDuration` (12s) before its slot. `driver/driver.mjs` is
>   the sole anvil miner, holds L1 **12s ahead of wall**, and runs `markAsProven`; without both, only
>   block 1 ever lands. (Subsumed the "S2 chain progress" spike.)
> - **Orchestration is host scripts + `docker run` nodes**, not pure docker-compose: anvil + driver +
>   wallet run on the host; sequencers run as containers. A compose file was not needed to meet the goal.
> - **node-v5 starts at cutover, not idle-before** (S3 outcome): one image ⇒ shared genesis ⇒ a node
>   pinned to the unregistered v5 version crashes. Genuine idle would need two different nightly tags.
> - Cutover uses the mainline `RegisterNewRollupVersionPayload` (2 actions, no reward-distributor drain).

A Docker-based harness to test applications across **multiple Aztec rollup versions** on a single
anvil L1: deploy a "v4" rollup, run a sequencer + do real L2 activity, deploy a "v5" rollup, cut the
canonical pointer over to it by impersonating governance, and repeat the activity on v5.

## End goal (success criteria)

A single operator (me) can run the whole flow and observe activity on **both** rollups:

1. `make up` — boot anvil, deploy shared L1 contracts + the v4 rollup, deploy the v5 rollup + a
   governance cutover payload, start both sequencers, run the **v4 smoke test** (mint + bridge fee
   juice, then deploy an account), and confirm the v5 sequencer is idle (not yet canonical).
2. `make upgrade` — impersonate governance, execute the deployed payload (makes v5 canonical), wait
   for the v5 sequencer to activate, and run the **v5 smoke test** (same mint+bridge+account-create).

Both smoke tests must pass. Iterate on the harness until this is reproducibly green from a clean anvil.

## Decisions (locked)

- **Published images only — nothing is built.** Both nodes run a published nightly,
  `aztecprotocol/aztec:5.0.0-nightly.20260601` (override via `.env`). The bravo branch and its
  V5-specific payload are NOT used.
- **Default version model:** one nightly tag for both nodes; the "v4" and "v5" rollups are two
  registry entries distinguished by a benign config knob (`provingCostPerMana`, the real v4→v5
  change: 25_000_000 → 12_500_000). Distinct config ⇒ distinct version hash ⇒ a real registry
  cutover, while both rollups stay node-compatible (same build genesis). (Alt: two different nightly
  tags for genuinely different protocol builds — `.env` switch.)
- **Cutover = mainline `RegisterNewRollupVersionPayload`** (`l1-contracts/src/periphery/`), shipped
  in the published image. Its `getActions()` is exactly two actions:
  `Registry.addRollup(newRollup)` (last-added = canonical, so this is the cutover) and
  `GSE.addRollup(newRollup)`. **No reward-distributor drain / no `updateRewardDistributor`** — the
  existing `RewardDistributor` is reused (backward compatible).
- **Execute the payload by impersonating the `Governance` contract** (no real proposal/vote/timelock,
  no time-warp): `anvil_impersonateAccount $GOV` + `anvil_setBalance` + `cast send $target $data
  --from $GOV --unlocked` for each action. This is byte-for-byte what `Governance.execute` does.
- **Committee size 0** for both rollups (the `--local-network` default). At size 0,
  `ValidatorSelectionLib` skips all proposer/attestation/committee checks ⇒ **no staking deposit and
  no committee-formation warp needed**. Any sequencer with a publisher key + ETH publishes.
- **Smoke test via the bundled `aztec-wallet` CLI** against the node URL + anvil RPC.

## Key research findings (so we don't re-derive)

- `governance` address = the Registry's `Ownable` owner = the deployed `Governance` **contract**
  (`Registry.getGovernance()`). The 4 cutover-relevant funcs are `onlyOwner` and callable directly
  by that address with no timelock.
- `Registry.getCanonicalRollup()` returns the **last** entry in `versions[]`; `addRollup` pushes and
  thereby makes the new rollup canonical. A new rollup is deployed but only *registered* when the
  governance payload runs.
- A node pins its rollup address at boot and does **not** migrate when canonical changes. So node-v4
  runs the v4 rollup for its whole life; node-v5 is what serves v5 after cutover.
- A `canonical`-following node whose build hashes (genesisArchiveRoot / vkTreeRoot /
  protocolContractsHash) don't match the current canonical rollup enters **standby** (liveness-only
  HTTP, polls registry every 60s) — it does not crash. Activation keys on hash *compatibility*, not a
  version label. (Same-image case: see spike S3 for how node-v5 idles.)
- Chain progress: `--local-network` normally runs in-process `AnvilTestWatcher` (warps L1 each slot)
  + `EpochTestSettler` (marks epochs proven with mock proofs). A multi-container harness must supply
  the equivalent — `anvil --block-time` for the L1 clock, and possibly a ported settler (`driver/`).
- Deploy + node must share genesis config per version (`--test-accounts`, `--sponsored-fpc`,
  prefunded set, `DEPLOY_AZTEC_CONTRACTS_SALT`) or the node sits in standby forever. Using the
  image's own `aztec deploy-l1-contracts` / `deploy-new-rollup` guarantees this.

### Reusable assets in the aztec monorepo (`~/aztec-clones/alpha`)
- `yarn-project/end-to-end/scripts/forward-compat/docker-compose.yml` — old+new stack on one shared
  anvil; closest existing pattern. Anvil service: `aztecprotocol/build:3.0`,
  `entrypoint: anvil --silent -p 8545 --host 0.0.0.0 --chain-id 31337`.
- `yarn-project/aztec/scripts/aztec.sh` — anvil bootstrap + full node env block.
- `yarn-project/end-to-end/scripts/ha/docker-compose.yml` — real `healthcheck` + `depends_on:
  condition: service_healthy` gating.
- Node readiness gate: `GET /status` on the RPC port (200 when healthy; auth-bypassed).
- Anvil flags reference: `yarn-project/ethereum/src/test/start_anvil.ts`.
- Cutover vehicle: `aztec deploy-new-rollup` CLI + `l1-contracts/script/deploy/DeployRollupForUpgrade.s.sol`
  (deploys rollup **and** `RegisterNewRollupVersionPayload`, emits `JSON DEPLOY RESULT`).
- Smoke flow reference: `aztec-up/test/bridge_and_claim.sh`,
  `yarn-project/cli-wallet/test/flows/create_account_pay_native.sh`,
  `yarn-project/end-to-end/src/spartan/setup_test_wallets.ts`.

## Architecture

One anvil L1; `node-v4` + `node-v5` (published nightly, different rollup); a foundry `tools`
container for deploy + impersonation; optional `driver` sidecar for chain progress. Two commands:
`make up`, `make upgrade`.

```
migration-test-infra/
  PLAN.md
  docker-compose.yml      # anvil, node-v4, node-v5, tools, (driver, otel)
  .env.example            # AZTEC_IMAGE[_V4/_V5], ports, anvil mnemonic, SALT, proving-cost knobs
  Makefile                # up / upgrade / smoke / logs / down / clean
  scripts/
    lib.sh                # state/addresses.json store, cast+jq helpers, /status & anvil waiters
    10_deploy_common_v4.sh
    20_deploy_v5.sh
    30_smoke.sh <v4|v5>
    40_assert_idle.sh
    50_upgrade.sh
  driver/                 # TS: AnvilTestWatcher + EpochTestSettler vs shared anvil (only if needed)
  state/                  # generated addresses + claim secrets (gitignored)
```

## Phases

### Phase 0 — Spikes (de-risk before wiring everything)
- **S1 — image & version model.** Pull the nightly. `aztec deploy-l1-contracts` against anvil; start
  a node; confirm `/status` healthy (hashes match). Deploy a 2nd rollup with changed
  `provingCostPerMana`; confirm distinct version hash + node still compatible. Decide
  same-tag-two-configs vs two-tags.
- **S2 — chain progress.** `anvil --block-time 12` + committee size 0: confirm node-v4 publishes ≥3
  L2 blocks and the bridge L1→L2 message becomes consumable. If the chain stalls at the
  proof-submission deadline, port `AnvilTestWatcher` + `EpochTestSettler` into `driver/`.
- **S3 — idle-then-activate.** Start node-v5 pre-registration (pinned to v5's version, or
  canonical-follow). Confirm graceful idle (standby/retry, not crash) and activation after cutover.
  Fallback if it crashes: start node-v5 at cutover time.

### Phase 1 — Compose skeleton
`anvil` service (8545, `--block-time`, chain 31337); `tools` service (foundry image; mount a clone's
`l1-contracts` only if forge is needed); healthcheck gating. `.env.example`, `Makefile up/down/logs`.

### Phase 2 — Deploy common + v4 (`10_deploy_common_v4.sh`)
Image `aztec deploy-l1-contracts --json`: registry, governance, GSE, fee+staking token,
RewardDistributor, v4 rollup. Flags: anvil RPC + chain 31337, deployer key, `--validators <seq>`,
`--test-accounts`, `--sponsored-fpc`, mock verifier, committee size 0, fixed
`DEPLOY_AZTEC_CONTRACTS_SALT`, v4 `provingCostPerMana`. Parse JSON → `state/addresses.json`.

### Phase 3 — Start v4 + smoke
`node-v4`: `aztec start --node --sequencer`, `ETHEREUM_HOSTS=http://anvil:8545`, `L1_CHAIN_ID=31337`,
`REGISTRY_CONTRACT_ADDRESS`, publisher key, port 8080, same genesis flags; gate on `/status`.
Smoke (`30_smoke.sh v4`) via `aztec-wallet`: `import-test-accounts` → `create-account
--register-only` → `bridge-fee-juice <amt> <acct> --mint --l1-rpc-urls http://anvil:8545
--l1-chain-id 31337` → advance ≥2 L2 blocks → `deploy-account --payment method=fee_juice,claim`.
Assert deployed.

### Phase 4 — Deploy v5 rollup + payload (`20_deploy_v5.sh`)
`aztec deploy-new-rollup --registry-address <reg>` (same image ⇒ genesis-correct) with v5
`provingCostPerMana`, committee size 0, mock verifier, same genesis flags → new rollup (deployed, not
registered). Then deploy `RegisterNewRollupVersionPayload(registry, newRollup)` — via bundled
bytecode + `cast`, or the `DeployRollupForUpgrade.s.sol` forge script (one-shot rollup+payload+JSON).
Append `state/addresses.json`: `v5Rollup`, `payload`, `v5Version`.

### Phase 5 — Start v5 (idle) + assert
`node-v5` (port 8081), per S3. `40_assert_idle.sh` asserts up-but-not-syncing pre-cutover. Closes
`make up`.

### Phase 6 — `make upgrade` (`50_upgrade.sh`)
`GOV=$(cast call $REGISTRY 'getGovernance()(address)')`; `anvil_impersonateAccount $GOV`;
`anvil_setBalance $GOV 1ether`; for each payload action `cast send $target $data --from $GOV
--unlocked`; `anvil_stopImpersonatingAccount`. Assert `registry.getCanonicalRollup() == v5Rollup`.
Wait node-v5 `/status` healthy. Smoke (`30_smoke.sh v5`, port 8081). Done.

### Phase 7 — Docs
`README.md` (prereqs, `make up`/`upgrade`, teardown, standby/hash troubleshooting), `.env.example`,
gitignore `state/`.

## Risks & mitigations
- **node↔contract genesis mismatch ⇒ permanent standby.** Mitigate: deploy each rollup with the same
  image that runs its node; share `--test-accounts`/`--sponsored-fpc`/prefund/SALT between deploy and
  node.
- **Chain stalls without an epoch settler.** Mitigate: `anvil --block-time`; port
  `AnvilTestWatcher`+`EpochTestSettler` into `driver/` if S2 shows a stall.
- **node-v5 crashes on unregistered pinned version.** Mitigate (S3): canonical-follow + standby, or
  start node-v5 at cutover.
- **Heavy image pull / x86-only proving.** The published image is `linux/amd64` (bb proving). Keep
  `platform: linux/amd64`; expect a large first pull.
- **`provingCostPerMana` may not be a deploy-time knob in this image** (env `AZTEC_PROVING_COST_PER_MANA`).
  If not, pick any other benign per-rollup config that changes the version hash without breaking node
  compatibility; confirm in S1.

## Operating notes
- L1 chain id 31337; anvil test mnemonic `test test … junk`. Deployer/publisher = anvil account 0.
- All generated addresses + claim secrets live under `state/` (gitignored).
- Iterate: build incrementally, run after each phase, keep anvil reproducible from clean state.
