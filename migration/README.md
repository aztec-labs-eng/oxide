# Oxide v4→v5 migration e2e

One reproducible run of the full oxide upgrade story on a local L1, against real AWS Nitro enclaves:

> deploy v4 oxide → use it → deploy v5 oxide → make v5 canonical → freeze v4 oxide (permissionlessly) → exit all v4 funds via the four refund flows → use v5 oxide.

The entrypoint is [`run.sh`](./run.sh). It drives three trees in order and is fail-fast and resumable.

## What it spans

| Tree     | Path (override via env)                      | Role                                                                                                                                                                                                                                     |
| -------- | -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Harness  | `migration/harness` (in-tree, `HARNESS_DIR`) | anvil (chain 31337) + Aztec **4.3.0** shared L1 / v4 rollup + **5.0.0-nightly.20260708** v5 rollup in one shared registry + node-v4 (:8080) + node-v5 (:8081) + chain driver (proves both rollups and populates the L1 Outbox per epoch) |
| v4 oxide | `~/apps/oxide` (Aztec 4.3.0 deps)            | deploys + uses v4 oxide; drains the v4 refunds                                                                                                                                                                                           |
| v5 oxide | `~/apps/oxide-v5` (Aztec 5.0.0 deps)         | deploys + uses v5 oxide                                                                                                                                                                                                                  |

v4 and v5 Aztec dependencies cannot coexist in one `node_modules`, so each oxide tree is a separate git worktree with its own install. The orchestrator changes directory between them per step. The AWS deploy env (`mitch`) and the harness are shared across both.

## Prerequisites

- **AWS SSO**: `aws sso login --profile oxide` (account `694559095512`, region `us-east-1`, `AdministratorAccess`). The deploy code and the SSM env-dumper resolve credentials via `aws configure export-credentials` automatically; the orchestrator exports `AWS_PROFILE=oxide`. An expired session aborts the run with a clear message.
- **Aztec toolchains** installed under `~/.aztec/versions/`: `4.3.0` (v4 build needs its `aztec-nargo` + bundled `bb`) and `5.0.0-nightly.20260708` (v5 build, and the chain driver). The orchestrator pins the v4 build toolchain explicitly.
- **Anvil / foundry**: the Aztec-bundled forge/cast at `~/.aztec/current/internal-bin` (the orchestrator prepends it to `PATH`).
- **Docker**: the harness runs the two Aztec node images (`aztecprotocol/aztec:4.3.0`, `:5.0.0-nightly.20260708`).
- **`jq`**, **`node`**, **`yarn`**.
- The env-`mitch` AWS scaffolding must already exist (ECR, launch templates, KMS, env-registry, `/oxide/mitch/*` SSM, including the terraform-seeded `/oxide/mitch/l1/chain-id=31337` and the `oxide/mitch/bridge-deployer-key` secret). This is a one-time Terraform step, not part of this run. The shared-L1 contracts themselves are (re)deployed on the anvil by the `shared-l1` step on every run.

## Run it

```bash
# Full sequence (steps 1..9; teardown is opt-in):
migration/run.sh

# Include teardown (terminate BOTH EC2 hosts) at the end:
migration/run.sh --teardown

# Resume after an interruption — steps before --from must already be green:
migration/run.sh --from deploy-v5

# Run a single step, or up to a step:
migration/run.sh --only freeze-v4
migration/run.sh --to use-v4

# Inspect the plan without running anything:
migration/run.sh --dry-run
migration/run.sh --steps
```

Each step is fail-fast: a non-zero exit aborts the run. The harness `up` is idempotent and `deploy/deploy` supports `--from <step>`, so re-running after a transient failure is safe.

### Running isolated in a shared env

`VERSION_LABEL_V4` / `VERSION_LABEL_V5` (default `v4` / `v5`) rename the per-version deploy state so two developers can run the migration concurrently against the same AWS env without colliding. The label is what each version's `deploy/deploy --version` scopes by: the `/oxide/<env>/versions/<label>/*` SSM tree, the `operator-<label>` L2 operator account, and the `oxide-tee-<env>-<label>-host` EC2 instance.

```bash
VERSION_LABEL_V4=mitch-v4 VERSION_LABEL_V5=mitch-v5 migration/run.sh --teardown
```

The harness is a local single anvil and is unaffected: its `state/addresses.json` keys and node ports stay `v4` / `v5` (the orchestrator reads them by that fixed "slot", independent of the deploy label). The shared `/oxide/<env>/l1/*` handles are deterministic and idempotent, so they are also not namespaced per developer.

## Step sequence

| #   | Step         | What runs                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| --- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | `harness-up` | `make up` in the harness: anvil + v4 rollup (canonical) + v5 rollup (deployed, not yet canonical) + node-v4 + node-v5 + chain driver. **No cutover yet.**                                                                                                                                                                                                                                                                                                                                                                                              |
| 2   | `shared-l1`  | Deploys the version-independent oxide L1 trio on the fresh anvil — CertManager + NitroValidator (the AWS-Nitro attestation root, on the uint384At-corrected fork) + the bridge ERC20 — and publishes their addresses to `/oxide/mitch/l1/{cert-manager,nitro-validator,test-token-address}`. Every version's portal binds these, so they must exist before `deploy-v4`. `make up` brings a fresh anvil that has only the rollups, so this runs on every clean run. Idempotent: a no-op when the seeded addresses already carry code on the live anvil. |
| 3   | `deploy-v4`  | From the v4 worktree: `deploy/deploy seed` + the full `01→06` deploy (real Nitro EC2). `04-register` renounces portal ownership, arming the permissionless-freeze path.                                                                                                                                                                                                                                                                                                                                                                                |
| 4   | `use-v4`     | Regenerates `scripts/.env` from SSM, then deposit→claim→transfer→withdraw→L1 finalize. Leaves the 4 refund residuals: frozen-notes (unspent L2 notes), frozen-deposit, unprocessed-deposit (created last, no filler running, so its inbox leaf stays unabsorbed), in-flight-withdrawal (a burn whose L1 finalize is deliberately not run; the burn tx is recorded to JSON).                                                                                                                                                                            |
| 5   | `deploy-v5`  | From the v5 worktree: `deploy/deploy seed` + `01→06` against node-v5, on its own Nitro EC2 host.                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 6   | `upgrade`    | `make upgrade` in the harness: governance cutover makes v5 canonical ⇒ v4 rollup non-canonical.                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 7   | `freeze-v4`  | Permissionless `ops:freeze` from a **non-owner** anvil EOA (acct[5]). Succeeds _because_ the v4 rollup is now non-canonical and the portal is ownerless.                                                                                                                                                                                                                                                                                                                                                                                               |
| 8   | `drain-v4`   | Drains all 4 refund categories: frozen-notes (per holder, against the frozen archive), in-flight-withdrawal (refund the published burn), frozen-deposit + unprocessed-deposit (real Noir refund proofs + enclave second-factor signature). Reconciles L1 ERC20 to "all funds back on L1".                                                                                                                                                                                                                                                              |
| 9   | `use-v5`     | Regenerates `scripts/.env` from SSM, then deposit→transfer→withdraw→L1 finalize on v5.                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| 10  | `teardown`   | (opt-in, `--teardown`) `deploy/deploy teardown` for v4 and v5 — terminates **both** EC2 hosts.                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

## How `.env` is built

The `ops:*` runners read a pure-dotenv `yarn-project/scripts/.env` (not SSM). After each deploy and before each usage phase the orchestrator regenerates that file from the `/oxide/mitch/versions/<version>/*` and `/oxide/mitch/l1/*` SSM handles via [`dump_env.mjs`](./dump_env.mjs), which reuses the deploy code's own `VersionState`. So a from-clean run never depends on a hand-edited file.

## Driving L2 blocks during waits

The local sequencer builds one L2 block per transaction, and L1→L2 messages (fee-juice claims, TEE registration, deposit/withdraw bridging) only ripen a couple of blocks past ingestion. With no L2 traffic, waits spin forever. The orchestrator runs a background **filler loop** ([`_drive_l2.mjs`](../yarn-project/scripts/helpers/_drive_l2.mjs)) during deposit/withdraw waits and stops it before leaving the unprocessed-deposit residual (whose inbox leaf must stay unabsorbed).

## Teardown discipline

The two EC2 Nitro hosts cost ~$0.17/hr each. After a completed run, tear them down:

```bash
migration/run.sh --only teardown --teardown
# or directly:
(cd ~/apps/oxide    && deploy/deploy teardown --env mitch --version v4 --yes)
(cd ~/apps/oxide-v5 && deploy/deploy teardown --env mitch --version v5 --yes)
```

Tear the harness down with `make clean` in `migration/harness` (or `run_in "$HARNESS_DIR" make clean`).
