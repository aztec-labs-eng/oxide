# Oxide v4→v5 migration e2e (Sepolia)

One reproducible run of the full oxide upgrade story against the real Aztec Sepolia testnet, real AWS Nitro enclaves, and the standing `dev` env:

> deploy v4 oxide → use it through stealth (SIPA) deposits → freeze v4 permissionlessly → deploy v5 oxide (its resolver cutover is the migration pivot) → move the accounts to v5 → recover all v4 funds straight into freshly resolved v5 stealth deposits → spend them on v5.

The entrypoint is [`run.sh`](./run.sh). Steps run in order, fail-fast, and are independently resumable.

## Substrate

- **Real rollups.** Two Aztec rollups live on Sepolia in one registry: v4 (non-canonical) and v5 (canonical), both producing and proving blocks, served by the hosted nodes `https://v4.testnet.rpc.aztec-labs.com` and `https://v5.testnet.rpc.aztec-labs.com`. Real sequencers and provers advance the chain and settle the Outbox, so there is no local chain, harness, or driver anywhere in the flow. L2 waits (enclave registration, the freeze-witness block, L1→L2 message ripening) self-drive sponsored filler txs — the dev profile's `selfDrivesL2Blocks` — so progress never depends on third-party traffic. Proof cadence is real: steps that need a proven checkpoint (the sweeps' L2 absorption, the freeze-witness block) can wait tens of minutes.
- **The `dev` env** (account 694559095512, profile `oxide-tee`, us-east-1). A run **takes ownership of it**: it redeploys the `v4` and `v5` version labels from scratch and moves the env's single resolver record between them (the deploy's `07-resolver-cutover`). Nothing else can rely on dev name resolution while a run is active, and two runs cannot execute concurrently.
- **The shared env layer is assumed standing**: the name Registry, ENS domain, resolver-service, account-service, paymaster, and entry point (deployed once by `deploy/deploy-env`); the shared L1 handles — ERC20 token, price feed, cert manager, nitro validator (`infra/scripts/shared-l1.sh`) — one set per env, so both portals escrow the same underlying token; the per-label seed inputs (node URL, pinned SponsoredFPC, funded relayer key); and the env secrets (L1 RPC URL, funded deployer key). Preflight verifies all of it.
- **Three trees.** This checkout is the driver — only the orchestrator runs here. v4 = a git worktree of the `v4` branch (Aztec 4.3.0 deps); v5 = a git worktree of `main`. Both refs are configurable (`v4_ref`/`v5_ref` in the workflow, `OXIDE_V4_DIR`/`OXIDE_V5_DIR` locally). The two dependency sets cannot share one `node_modules`, so each version tree has its own install and the orchestrator changes directory between them per step. See [SETUP.md](./SETUP.md).

## Design

- **Everything is SIPA.** A deposit resolves a registered name via CCIP-Read to a fresh stealth deposit address and transfers ERC20 to it; a relayer sweeps it into the portal, and the recipient lazily claims on L2. Direct `portal.deposit` appears nowhere in the flow.
- **Relayers run with `--allow-unprofitable`.** The deploy also funds both subsidy managers (`08-fund-subsidies`), so sweeps and finalizations land regardless of pricing.
- **No withdrawals.** Post-freeze, recovery is v4's only exit — and each recovery pays its `l1Recipient` as a freshly resolved SIPA of the same name. After the v5 resolver cutover those are v5 deposits, so draining v4 and funding v5 are the same act.
- **Four residuals.** The freeze anchors at the rollup's last proven checkpoint, which erases the unproven window (~one epoch) from frozen history — so the recoverable categories split on that boundary. Staged before it: unspent L2 notes (op and bob), recovered by `ops:withdraw-frozen-notes`, and a swept-never-claimed deposit (carol), recovered by `ops:refund-swept-deposit`, which re-derives the deposit facts from chain state (SIPABroadcaster notes + the portal's `Deposit` events) since a stealth deposit leaves no residual file. Staged inside it, right before the freeze: dave's claim of his pre-boundary deposit (erased ⇒ unclaimed in frozen history, recovered by `ops:refund-swept-deposit --assume-unclaimed` — the pending-state claimed-filter must be bypassed) and erin's whole deposit (its L2 absorption erased ⇒ an unprocessed inbox leaf, recovered by `ops:refund-unprocessed-swept-deposit`). If an epoch proof lands mid-staging the run records the lost race and the drain falls back to the ordinary paths (frozen notes for dave, swept-deposit for erin). The in-flight-withdrawal residual needs a burn proven mid-epoch with the epoch outbox unsettled; whether the testnet's prover ever exposes that state is unverified, so it stays out.
- **Per-run aliases** (`op-<runid>`, `bob-<runid>`, `carol-<runid>`, `dave-<runid>`, `erin-<runid>`): the shared Registry outlives runs, and a reused name would still carry the previous run's record (possibly already pointed at an older v5).

## Run it

```bash
migration/run.sh                    # steps 1..8 (teardown is opt-in)
migration/run.sh --teardown         # include terminating both labels' EC2 hosts at the end
migration/run.sh --from drain-v4    # resume at a step (earlier steps must already be green)
migration/run.sh --only freeze-v4   # run a single step
migration/run.sh --to use-v4        # run up to and including a step
migration/run.sh --dry-run          # print the selected step plan
migration/run.sh --steps            # list step names
```

Deposit/transfer amounts are env-overridable (`DEPOSIT_OP`, `TRANSFER_OP_BOB`, `DEPOSIT_CAROL`, `DEPOSIT_DAVE`, `TRANSFER_DAVE_SELF`, `DEPOSIT_ERIN`, `TRANSFER_V5`; 18-dec token units).

## Step sequence

| #   | Step               | What runs                                                                                                                                                                                                                                                                                                                                                                                       |
| --- | ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `preflight`        | AWS session, both node URLs (Sepolia, live rollup versions), shared env + L1 handles, v5 worktree present + installed, deployer/relayer balances                                                                                                                                                                                                                                                |
| 2   | `deploy-v4`        | `teardown --complete` of the `v4` label, re-seed (node URL, pinned FPC, live rollup-version pin), deploy `01→08` — real Nitro EC2, ownership renounced, resolver cut over to v4, subsidy managers funded. `09-smoke` is excluded: its direct operator deposit would sit in the portal escrow forever and break the drain's escrow-0 reconciliation. Starts a fresh run (wipes `state/run.json`) |
| 3   | `use-v4`           | Create the five per-run accounts, `ops:register-name` each; SIPA-deposit to op → wait for the sweep → transfer op→bob (lazy-claims); SIPA-deposits to carol and dave left unclaimed. Records observed amounts                                                                                                                                                                                   |
| 4   | `freeze-v4`        | Wait until the v4 proven tip covers step 3 (the freeze anchors at the last proven checkpoint), then stage the erased-history residuals in the freshly opened unproven window — dave's claim (a self-transfer) and erin's deposit — record whether an epoch proof raced the staging, and `ops:freeze` — permissionless because the portal is ownerless and the v4 rollup non-canonical           |
| 5   | `deploy-v5`        | Same rebuild for the `v5` label from the v5 tree; its resolver cutover moves the env's deposits to v5 — the migration pivot                                                                                                                                                                                                                                                                     |
| 6   | `upgrade-accounts` | Copy the account files to the v5 tree, then `ops:upgrade-account` per alias: re-derive the v5 address, deploy the account on v5, `updateUserL2Address` in the Registry                                                                                                                                                                                                                          |
| 7   | `drain-v4`         | Per alias: resolve a fresh (now v5) SIPA and recover into it — frozen notes for op and bob, the swept-unclaimed deposit for carol, dave's claim-erased deposit (`--assume-unclaimed`), erin's unprocessed leaf (or the lost-race fallbacks); wait for the v5 sweeps; assert the v4 portal escrow is 0                                                                                           |
| 8   | `use-v5`           | Wait until each recovered balance is spendable on v5 (lazy claim), transfer op→bob, print final balances                                                                                                                                                                                                                                                                                        |
| 9   | `teardown`         | (opt-in `--teardown`) terminate both labels' Nitro + relayer hosts                                                                                                                                                                                                                                                                                                                              |

## State & reconciliation

Run state lives in `migration/state/run.json` (gitignored): the run id, per-run aliases, and every observed amount (sweeps on v4, recovery sweeps on v5). The hard invariants: the v4 portal ERC20 escrow reconciles to **0** after the drain, and each alias's v5 balance reaches what its recovery sweep delivered. `use-v5` prints the final balances.

Each step regenerates the acting tree's `yarn-project/scripts/.env` from the `/oxide/dev/*` SSM handles via [`dump_env.mjs`](./dump_env.mjs) and rebuilds the scripts workspace, so a resumed run never depends on a hand-edited file.

## Teardown discipline

Each label runs two EC2 hosts (Nitro enclave + relayer). After a completed run:

```bash
migration/run.sh --only teardown --teardown
# or directly:
(cd <v4-tree> && deploy/deploy teardown --env dev --version v4 --yes)
(cd <v5-tree> && deploy/deploy teardown --env dev --version v5 --yes)
```
