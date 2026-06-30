# Env-registry `<env>.json` — target layout

The CloudFront-fronted deployment record (`dev.json`, `staging.json`). One object per env: a `shared` block (env-level, version-independent) plus `versions.<v>.{current, history}`. This doc defines the layout we want and the migration to reach it. Producer schema = `yarn-project/scripts/src/generated/env-registry.schema.json`.

## Principle

**Every field is required.** No optionals. A field that is genuinely not-yet-provisioned carries a sentinel value (zero address / empty string / `"0"`), never an absent key. Optionality today exists only to tolerate old documents; we remove it and migrate the old documents instead. Consumers that read a subset (e.g. the relayer, per-mode) relax on their own side — the canonical published schema stays strict.

Anything env-wide lives in `shared` exactly once. Anything bound to a single portal deployment lives in the version entry. A value that is the same across every version does not get copied into each version block.

## `shared` (all required)

| Field | Type | Sentinel (not yet set) | Source |
|---|---|---|---|
| `chainId` | numstr | — (always known at env deploy) | `l1/chain-id` |
| `registry` | L1 | `0x0…`(40) | env contracts |
| `paymaster` | L1 | `0x0…`(40) | env contracts |
| `accountFactory` | L1 | `0x0…`(40) | env contracts |
| `resolverProofVerifier` | L1 | `0x0…`(40) | env contracts |
| `depositFeeStore` | L1 | `0x0…`(40) | env contracts |
| `entryPoint` | L1 | `0x0…`(40) | pinned (4337 v0.8) |
| `sipaFactory` | L1 | `0x0…`(40) | env contracts (linked lib) |
| `zkTranscriptLib` | L1 | `0x0…`(40) | env contracts (linked lib) |
| `token` | L1 | `0x0…`(40) | shared L1 handle |
| `certManager` | L1 | `0x0…`(40) | shared L1 handle |
| `nitroValidator` | L1 | `0x0…`(40) | shared L1 handle |
| `ensDomain` | str | `""` | ENS step |
| `ensNode` | hash:64 or `""` | `""` | ENS step |
| `resolverGatewayUrl` | str | `""` | resolver host |
| `accountServiceUrl` | str | `""` | account host |

## `versions.<v>.current` and each `history[]` entry (all required)

| Field | Type | Sentinel (legacy entry lacked it) | Source |
|---|---|---|---|
| `version` | label | — | parent key |
| `gitSha` | hash:40 | `0x0…`→`0…`(40) | provenance |
| `timestamp` | date-time | — | provenance |
| `portal` | L1 | `0x0…`(40) | DeployPortal |
| `pool` | L1 | `0x0…`(40) | DeployPortal |
| `subsidyManager` | L1 | `0x0…`(40) | DeployPortal |
| `frozenNotesRefundVerifier` | L1 | `0x0…`(40) | DeployPortal |
| `frozenDepositRefundVerifier` | L1 | `0x0…`(40) | DeployPortal |
| `unprocessedDepositRefundVerifier` | L1 | `0x0…`(40) | DeployPortal |
| `l2Token` | L2 | `0x0…`(64) | L2 deploy |
| `l2Publisher` | L2 | `0x0…`(64) | L2 deploy |
| `pcr0` | hash:96 | `0…`(96) | enclave |
| `enclaveUrl` | uri | — (every version ran one) | enclave |
| `rollupVersion` | numstr | `"0"` | aztec wiring |
| `frozenNotesRefundVkSha256` | hash:64 | `0…`(64) | build |
| `frozenDepositRefundVkSha256` | hash:64 | `0…`(64) | build |
| `unprocessedDepositRefundVkSha256` | hash:64 | `0…`(64) | build |

Types: **L1** = `0x`+40 hex · **L2** = `0x`+64 hex · **hash:N** = N hex chars · **numstr** = `^[0-9]+$` · **label** = `^[a-z][a-z0-9-]{0,30}$`. Address patterns admit the zero address, so the sentinel validates.

## What changes from today

**Optional → required (migrate old docs to fill them):**

| Field | Block | Why it was optional | Resolution |
|---|---|---|---|
| `pool` | version | pre-Atlatl history | always emitted now; backfill old history with `0x0…` |
| `l2Publisher` | version | pre-publisher history | always emitted now; backfill |
| `unprocessedDepositRefundVerifier` | version | portals predating the circuit | always emitted now; backfill |
| `sipaFactory` | shared | not captured on early env deploys | backfill (re-record real lib, else `0x0…`) |
| `zkTranscriptLib` | shared | not captured on early env deploys | backfill |
| `ensDomain` / `ensNode` | shared | empty until ENS wired | required key, `""` until set |
| `resolverGatewayUrl` | shared | empty until host up | required key, `""` until set |
| `accountServiceUrl` | shared | empty until host up | required key, `""` until set |

**Moved version → shared** (env-wide values that were copied into every version entry): `token`, `certManager`, `nitroValidator`. Single source of truth, no per-version duplication. Trade-off accepted: a version entry no longer records the cert/validator/token it was individually bound to; provenance for that lives in `gitSha` + history. Migration lifts these from `versions.v4new.current` (the live env's canonical deployment) into `shared` and drops the per-version copies.

**New fields:**
- `subsidyManager` (version) — deployed by `DeployPortal` alongside `pool`, already cached in version SSM, but never published. The tipped-withdrawal processor needs it (`Pool.processWithdrawals(portal, subsidyManager, …)`). Publishing `pool` without its paired `subsidyManager` is the half-published gap we close.
- `unprocessedDepositRefundVkSha256` (version) — the unprocessed verifier address is published; its VK-provenance hash was the only one of the three missing. Add it so all three refund verifiers carry address + VK hash symmetrically.
- `chainId` (shared) — the env's L1 chain. Known at env-deploy time, lives in SSM, but absent from the document; add it so the record is self-describing.

## Migration

`schemaVersion` stays `"2"` — the live `"2"` documents are transient WIP, so we define `"2"` as this layout rather than bump. A standalone migration script (run manually, not in the orchestrator) rewrites each live `<env>.json` in place:

1. Source the env-wide `shared` block from `versions.v4new.current` (the live env's canonical deployment): lift `token` / `certManager` / `nitroValidator` into `shared`, then delete them from every `current` and `history[]` entry.
2. Add the remaining `shared` fields (`chainId` from SSM; `sipaFactory`/`zkTranscriptLib` from SSM or `0x0…`); set any missing ENS/URL fields to `""`.
3. For every `current` and `history[]` entry, fill missing `pool` / `l2Publisher` / `unprocessedDepositRefundVerifier` / `subsidyManager` / `unprocessedDepositRefundVkSha256` with their sentinels.
4. Validate the whole document against the schema before upload.

## Code touch points (for the follow-up change, not this doc)

- `scripts/src/generated/env-registry.schema.json` — keep `const "2"`; move the three handles into `shared`; add `subsidyManager`, `unprocessedDepositRefundVkSha256`, `chainId`; make every property `required`; keep zero-admitting address patterns.
- `scripts/src/lib/env_registry.ts` — `SharedConfig` drops optional `?` markers, gains `token`/`certManager`/`nitroValidator`/`chainId`; `DeploymentEntry` gains `subsidyManager` + the third VK hash; `zeroShared()` seeds the new shared fields.
- `scripts/src/lib/state.ts` — `VersionDeployment` adds `subsidyManager`, drops the three moved handles; `readDeployment()` reads `subsidy-manager`; the third VK hash is derived in `update_env_registry.ts`.
- `scripts/src/lib/env_state.ts` — `EnvState` exposes `certManager`/`nitroValidator`/`chainId` so `env_publish` can write them into `shared`.
- `scripts/src/deploy/migrate_env_shared.ts` — the in-place rewrite above.
- `apps/registration-ui/src/env-registry.ts` + `tests/fixtures/dev.json` — still **schema v1** (flat `deployments[tag]`, dead `eifSha256`); rewrite the reader and regenerate the fixture against this layout.

## Example (fully populated)

```json
{
  "schemaVersion": "2",
  "shared": {
    "chainId": "11155111",
    "registry": "0x…", "paymaster": "0x…", "accountFactory": "0x…",
    "resolverProofVerifier": "0x…", "depositFeeStore": "0x…", "entryPoint": "0x4337…F108",
    "sipaFactory": "0x…", "zkTranscriptLib": "0x…",
    "token": "0x…", "certManager": "0x…", "nitroValidator": "0x…",
    "ensDomain": "oxide.eth", "ensNode": "0x…",
    "resolverGatewayUrl": "https://…/{sender}/{data}.json", "accountServiceUrl": "https://…"
  },
  "versions": {
    "v4": {
      "current": {
        "version": "v4", "gitSha": "…", "timestamp": "2026-06-30T00:00:00.000Z",
        "portal": "0x…", "pool": "0x…", "subsidyManager": "0x…",
        "frozenNotesRefundVerifier": "0x…", "frozenDepositRefundVerifier": "0x…", "unprocessedDepositRefundVerifier": "0x…",
        "l2Token": "0x…", "l2Publisher": "0x…",
        "pcr0": "…", "enclaveUrl": "https://…/rpc", "rollupVersion": "1",
        "frozenNotesRefundVkSha256": "…", "frozenDepositRefundVkSha256": "…", "unprocessedDepositRefundVkSha256": "…"
      },
      "history": []
    }
  }
}
```
