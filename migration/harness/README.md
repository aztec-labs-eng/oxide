# migration-test-infra

> **Vendored, frozen snapshot** of [`just-mitch/migration-test-infra`](https://github.com/just-mitch/migration-test-infra)
> at commit `27381ff`, consumed by the oxide v4→v5 migration e2e as the local L1 + dual-rollup substrate.
> Local edits to `.env.example` and the prerequisites/override notes below track the two-version defaults
> baked into `scripts/lib.sh` (v4 = 4.3.0, v5 = 5.0.0-nightly.20260528); the scripts and `driver/` are
> upstream-verbatim. The authoritative run/setup docs are [`../README.md`](../README.md) and
> [`../SETUP.md`](../SETUP.md); this file describes the harness itself.

A local harness for exercising **Aztec applications across rollup versions**. It runs one anvil L1 and
two Aztec sequencers against it, deploys a "v4" and a "v5" rollup into one shared registry, and runs
real L2 activity (bridge fee juice, create an account) against each. `make up` brings both nodes up with
**v4 canonical** and v5 registered-but-not-canonical; `make upgrade` is the governance cutover that flips
canonical to v5.

Everything uses **published images / packages — nothing is built.**

```
make up        # anvil + deploy v4 & v5 + register v5 (v4 stays canonical) + both sequencers + v4 & v5 smoke
make upgrade   # governance cutover: make v5 canonical (demote v4) + re-smoke v5
make down      # stop everything   (make clean also wipes state)
```

A passing run proves account creation funded by **bridged, minted fee juice** works on *both* rollups.

The Aztec registry tracks two distinct notions. A version is **registered** once it has been added via
`Registry.addRollup` — `getRollup(version)` resolves it, and a sequencer node refuses to start against a
version the registry cannot resolve. A version is **canonical** when it is the last element of the
registry's `versions[]` array (`getCanonicalRollup()`); exactly one is canonical at a time, and only the
canonical rollup's portal is permissionlessly freezable. `addRollup` does both at once (registers AND
makes canonical), so the harness registers v5 with `addRollup` and then reasserts v4 as canonical by
pointing the canonical slot back at it. Both nodes serve their own rollup (each is pinned to its rollup
version at boot); v4 stays canonical — and therefore NOT freezable — until `make upgrade`.

## Prerequisites

- Docker (linux/amd64 image; bb proving is x86-only)
- Foundry (`anvil`, `cast`) and `jq`, `node` on PATH
- Both per-version Aztec npm toolchains, each **matching its node image**, installed via aztec-up:
  ```bash
  aztec-up install 4.3.0
  aztec-up install 5.0.0-nightly.20260528
  ```
  If aztec-up's bundled foundryup step trips on a running anvil, the npm packages may not install.
  Recover by pinning EXACT versions (a caret resolves a nightly to a different `-private` build):
  ```bash
  cd ~/.aztec/versions/5.0.0-nightly.20260528
  printf '{"dependencies":{"@aztec/aztec":"5.0.0-nightly.20260528","@aztec/bb.js":"5.0.0-nightly.20260528","@aztec/cli-wallet":"5.0.0-nightly.20260528"}}' > package.json
  npm install
  ```

Copy `.env.example` to `.env` to override any defaults (per-version image/toolchain, ports, slot timing, etc.).

## What `make up` does

1. **anvil** on `:8545` (chain id 31337).
2. **Deploy shared L1 contracts + the v4 rollup** with the node image's own `aztec deploy-l1-contracts`
   (guarantees the node and the contracts share genesis hashes). Knobs: `--sponsored-fpc`,
   `--test-accounts`, mock verifier, target committee size **0** (any sequencer publishes, no stake,
   no committee warp), Aztec slot 24s, v4 proving cost 25e6.
3. **Chain driver** (`driver/driver.mjs`) — see below.
4. **v4 sequencer** (`aztec start --node --sequencer`, container `node-v4` on `:8080`).
5. **v4 smoke test** — mint + bridge fee juice to a fresh account, then deploy that account paying with
   the bridged claim.
6. **Deploy the v5 rollup contract** via `aztec deploy-new-rollup` (proving cost 12.5e6 → a distinct
   rollup *version* hash but the same genesis, so one image serves both). This deploys the rollup but
   does not register it.
7. **Register the v5 rollup** in the shared registry by impersonating the governance contract and
   calling `Registry.addRollup(v5)` (mirrored on the GSE), then **reassert v4 as canonical** by pointing
   the registry's canonical slot back at v4. v5 is now registered (its node can resolve its rollup) but
   v4 remains canonical.
8. **v5 sequencer** (`aztec start --node --sequencer`, container `node-v5` on `:8081`), pinned to the
   v5 rollup version. Once it is healthy the driver is restarted to prove both rollups.
9. **v5 smoke test** — same bridge + account-create flow on v5.
10. **Assert `registry.getCanonicalRollup() == v4`** — v4 is canonical, v5 deployed-but-not-canonical.

## What `make upgrade` does

1. The governance cutover: make v5 the registry's canonical rollup, demoting v4 (run standalone against
   a registry where v5 was never added, it registers v5 first).
2. Assert `registry.getCanonicalRollup() == v5`. v4 is now non-canonical, so its portal is
   permissionlessly freezable.
3. Re-assert the driver proves both rollups; the **v5 sequencer** (`node-v5` on `:8081`) is already
   running from `make up`.
4. **v5 smoke test** — same bridge + account-create flow on v5, now as the canonical rollup.

## The chain driver (why it exists)

A standalone `aztec start` sequencer decides the current slot from its **wall clock** and its publisher
submits each propose tx `ethereumSlotDuration` (12s) **before** the target L2 slot begins (designed for
real-Ethereum mempool latency). On anvil there is no such latency, and the rollup requires
`header.slot == getCurrentSlot()` (derived from the L1 block timestamp). So `driver/driver.mjs`:

- is the **sole block producer** (anvil automine + interval mining off) and mines holding the L1
  timestamp **`LEAD_SEC` = 12s ahead of wall clock**, so a propose submitted at `slotStart - 12s` is
  mined at `≈ slotStart`, inside its target slot; and
- **marks pending checkpoints proven** (`markAsProven`, the cheat the in-process `AnvilTestWatcher`
  runs in `--local-network`), so the pending chain finalizes instead of being pruned past the proof
  window.

Without both, only the first L2 block ever lands. One driver serves both rollups (two "sole miner"
drivers would fight over block production).

## Layout

```
Makefile              up / upgrade / smoke-v4 / smoke-v5 / down / clean / status / logs-*
scripts/lib.sh        config, address store, readiness waiters, start_node, smoke
scripts/up.sh         bring-up: deploy v4 & v5, register v5, both sequencers, v4 & v5 smoke
scripts/upgrade.sh    ensure v5 canonical + re-smoke v5
scripts/driver.sh     start/stop the chain driver
scripts/smoke.sh      re-run a smoke test
scripts/down.sh       teardown
driver/driver.mjs     sole-miner time driver + markAsProven (uses @aztec/ethereum RollupCheatCodes)
state/                generated addresses.json, wallet DBs, logs   (gitignored)
```

## Notes & limitations

- **node-v5 requires the v5 rollup to be registered, but registration and canonical are separable.**
  `deploy-new-rollup` deploys the rollup contract but does not register it; a node pinned to an
  unregistered rollup version crashes (`Rollup address is undefined`). Registration is `Registry.addRollup`,
  which both registers AND makes the added rollup canonical (no add-without-canonical). But the registry
  keeps every added version resolvable forever, while `getCanonicalRollup()` is just whatever sits in the
  last `versions[]` slot. So `make up` adds v5 (node-v5 boots) and then points the canonical slot back at
  v4 — giving "v4 canonical, v5 registered-but-not-canonical". `make upgrade` moves the canonical slot to
  v5. The canonical reassertion writes the registry's `versions[]` last element directly (anvil
  `setStorageAt`), since `addRollup` reverts on re-adding an already-registered version.
- The fee-asset faucet (`FeeAssetHandler`) is not advertised in `getNodeInfo`, so the wallet's
  `bridge-fee-juice --mint` fails; the harness mints via `FeeAssetHandler.mint(addr)` (a public faucet)
  and bridges without `--mint`.
- Smoke tests need ≥2 L2 blocks between bridge and claim; the harness produces them with two
  sponsored-FPC account deploys.
- Addresses are deterministic on a fresh anvil but are parsed from deploy output into
  `state/addresses.json` regardless.
