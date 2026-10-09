# Inter-rollup migration tests

The inter-rollup migration tests prove on every pull request that user funds move from each source to the code under test, which plays the destination. A source is a supported old Oxide deployment, or the current code itself in the self-migration. The tests run the source's own code against the destination's code on one shared L1, freezes the source the way a real cutover does, recovers every kind of stranded funds, and spends them on the destination.

## Contents

- [1. Summary](#1-summary)
- [2. Terms](#2-terms)
- [3. Components](#3-components)
- [4. One run, step by step](#4-one-run-step-by-step)
- [5. How user funds move](#5-how-user-funds-move)
- [6. Worked examples](#6-worked-examples)
- [7. The cross-version boundary](#7-the-cross-version-boundary)
- [8. Read paths after the freeze](#8-read-paths-after-the-freeze)
- [9. Cutover checks](#9-cutover-checks)
- [10. Source artifacts](#10-source-artifacts)
- [11. Required scenarios](#11-required-scenarios)
- [12. The CI check](#12-the-ci-check)
- [13. What the next change costs](#13-what-the-next-change-costs)
- [14. Limits](#14-limits)

## 1. Summary

An Oxide upgrade to a new Aztec rollup version freezes the old Oxide portal. Users then recover their funds from the frozen portal and move them to the new deployment. A bug in either path strands user funds. The tests catch that bug before a cutover.

The tests have three properties:
- **Old code is real.** Each source runs from a self-contained artifact of its own released commit, pinned by sha256. The test never builds an old-version transaction or proof.
- **Destination code is production code.** The destination's rollup, portals, relayer policy and wallet flows run as they run in prod.
- **Only production values cross.** The two versions run in separate processes. They exchange only what crosses between versions in prod: L1 addresses, chain data, calldata and amounts.

![The tests at a glance](./migration_tests/d1-overview.png)

## 2. Terms

- **Source:** a deployment that users migrate from: a supported old deployment, or the current code in the self-migration. `migration/sources.json` has one entry for each source.
- **Destination:** the deployment that users migrate to. The code under test plays it.
- **Current code:** the code on the branch under test.
- **Self-migration:** a run in which the current code is both the source and the destination. It proves the current code's runner on every pull request, before this release becomes an old release.
- **Inter-rollup source:** a source on an older Aztec rollup. Its portal freezes after the destination rollup becomes canonical.
- **Intra-rollup source:** a source on the destination's own rollup. Its portal stays live.
- **Source runner:** a process that runs one source's code behind the migration protocol. Every branch carries one.
- **Scenario:** one user position in one portal, from seed to a spend on the destination. For example, `dai-frozen-notes`.

## 3. Components

![Components](./migration_tests/d2-components.png)

| Part | Path | Job |
|---|---|---|
| Source list | `migration/sources.json` | The supported sources as data, one entry for each source: id, kind, commit, Aztec version, protocol version, portals, artifact file and sha256, and prod labels. The self-migration entry has `fromCheckout` in place of a pin. |
| Protocol library | `yarn-project/migration-lib` | The versioned protocol, the runner client and server, artifact checks, the source-list schema, and the scenario catalog. It depends only on zod, so every branch carries the same copy. |
| Source runner | `yarn-project/end-to-end/src/migration_runner` | One release's source-side behavior. It reuses that release's e2e fixtures, clients and snapshot service. |
| Test harness | `yarn-project/end-to-end/src/test_utils/inter_rollup` | Starts the runner, switches the Registry, deploys the destination portals, and wraps each step for error messages. |
| Test suite | `yarn-project/end-to-end/src/inter_rollup.migration.ts`, `migration/test.sh` | For each source, runs every required scenario and checks the end state. |
| Artifact scripts | `migration/build-source-artifact.sh`, `migration/stage-source-artifact.sh` | Build an artifact from a clean checkout of a commit. |
| Workflows | `migration-artifacts.yml`, `ci-migration.yml` | Publish artifacts for `prod/v*` and `migration-test/*` tags. Run the tests on pull requests. |

The test process owns anvil and the run. It runs the current code and plays the destination. The source runner is a child process with its own Node, Aztec SDK and toolchain binaries. Two Aztec SDK versions cannot share one process, because native socket names collide and classes fail `instanceof` across versions.

## 4. One run, step by step

![One run](./migration_tests/d3-flow.png)

1. The test starts anvil and the destination rollup. It starts the source runner from the pinned artifact. `hello` must report the pinned commit, the Aztec version, a protocol version that the test speaks, and every recovery that the source must run.
2. The runner deploys its rollup and portals on the shared L1 and puts user funds in each required state.
3. A non-owner freeze must fail while the source rollup is canonical. The test then adds the destination rollup to the shared Registry and makes it canonical.
4. The runner freezes each source portal from a fresh account.
5. The runner finds each user's frozen notes with its own PXE and reads the archive at the freeze checkpoint. Then it sets up the read path that the run tests (section 8). Every later recovery reads the chain through that path.
6. The test reads the Registry bindings and the freeze state on L1 (section 9).
7. For each scenario, the destination wallet derives the user's destination SIPA. The runner builds the recovery calldata with real refund proofs. A refund pays the SIPA. A withdrawal pays the L1 address that its burn committed to.
8. The user broadcasts the calldata as an L1 operation on the destination. For a withdrawal, a third party broadcasts it. The destination relayer runs it with its production policy.
9. For a withdrawal, the user moves the funds to the SIPA. The destination relayer sweeps the SIPA into the destination portal. The user claims on the destination and spends a settled note.
10. The test checks the exact amounts, the empty source portals, and that every required scenario completed.

## 5. How user funds move

![User funds](./migration_tests/d4-user.png)

| Position at the freeze | Recovery | Who acts |
|---|---|---|
| Private notes | Frozen-notes refund. More than ten notes need more than one proof. | The user broadcasts. The destination relayer runs it. |
| Deposit in the frozen state, not claimed | Frozen-deposit refund | Same |
| Deposit after the frozen state | Unprocessed-deposit refund | Same |
| Plain withdrawal burned before the freeze, not finalized | A third party settles it to the burn's recipient. The user moves the funds on to the destination. | The destination relayer, then the user |

A named user migrates into an `UpdateMetadataSIPA` instead of a deposit SIPA. Its sweep deposits into the destination portal and also rewrites the user's name record through `NamePortal`. One frozen-notes scenario takes this path, so a refund built by v5 code funds a v6 metadata SIPA.

Every refund pays the destination SIPA the amount minus the relayer tip. The test checks this with the L1 `Transfer` events, not with the runner's report. The SIPA sweep makes one deposit into the destination portal, and the test checks the credited amount after `DEPOSIT_FEE`.

## 6. Worked examples

These examples follow real users through the v5 to v6 cutover. The amounts are the ones in the test's scenario catalog, and DAI has 18 decimals.

### 6.1 The cutover over time

![Cutover timeline](./migration_tests/d9-timeline.png)

In production, the cutover takes weeks. The v5 rollup stays canonical until governance adds v6 to the shared Registry. After that switch, anyone can freeze the v5 portal. The freeze pins the last proven archive, and every recovery proves against that archive. For about 30 days, the v5 node and a v5 PXE stay live, so wallets find their notes and build refunds. After the node stops, a snapshot of the frozen chain answers the same reads. One test run reproduces each phase in order, in minutes.

### 6.2 Alice: private notes at the freeze

![Alice migrates frozen notes](./migration_tests/d10-alice.png)

Alice holds 1,500 DAI in private notes on v5 when the portal freezes.

- **Alice** finds her notes with a v5 PXE, and her v6 wallet derives her deposit SIPA on v6. v5 code builds the refund with a real proof. It pays 1,480 DAI to the SIPA and a 20 DAI tip to whoever runs it.
- **The relayer** finds the refund that Alice broadcasts on v6, pays the L1 gas, and runs it on the frozen v5 portal. It keeps the 20 DAI tip. It then runs the SIPA sweep, which deposits 1,480 DAI into the v6 portal.
- **State changes.** The v5 portal pays out 1,500 DAI and records the refund, so a replay reverts. The v6 portal takes in 1,480 DAI. After the 0.25 DAI deposit fee, Alice claims 1,479.75 DAI on v6 and spends it.

In the test, the v5 runner plays the v5 half of Alice's wallet, and the test process plays the v6 half. The test checks every amount above on L1, from the `Transfer` and `Deposit` events.

### 6.3 Bob: a withdrawal in flight at the freeze

![Bob's withdrawal settles](./migration_tests/d11-bob.png)

Before the freeze, Bob burned 700 DAI on v5 to his L1 address, and nobody finalized the withdrawal. The data that rebuilds a plain withdrawal is public in the burn transaction. So a third party, with no source relayer and no help from Bob, settles it on the frozen portal. It pays 677 DAI to Bob's L1 address and keeps a 23 DAI tip. Bob then moves the 677 DAI to his v6 deposit SIPA. After the 0.25 DAI fee, he claims 676.75 DAI on v6. A second scan of the v5 chain must then find nothing left to settle.

In the test, the v5 runner scans the frozen chain and builds the withdrawal call with v5 code. The destination relayer runs it as the third party.

### 6.4 Carol: a named user

Carol has a registered name. She migrates like Alice, but into an `UpdateMetadataSIPA`, not a deposit SIPA. Her 1,300 DAI refund pays 1,275 DAI to the metadata SIPA, after a 25 DAI tip. Its sweep deposits into the v6 portal, and it also rewrites her name record through `NamePortal`. After the 0.5 DAI sweep fee, she claims 1,274.50 DAI. The test checks the amount and the rewritten record.

### 6.5 Who plays whom

![Who plays whom](./migration_tests/d12-actors.png)

One test run plays every actor in the cutover. The v5 runner plays everything that runs v5 code: the users' v5 wallets, the v5 node or its snapshot, and the v5 enclave signer. The test process plays everything that runs v6 code: the users' v6 wallets, the v6 rollup and the production relayer. The stand-ins that do not run production code are the governance vote, the enclave hardware, the L1 itself, and the L2 transaction and epoch proofs, which are synthetic. Refund proofs are real.

## 7. The cross-version boundary

![Protocol](./migration_tests/d5-protocol.png)

- One JSON object per line. The test writes requests to the runner's stdin. The runner writes responses to file descriptor 3, so its logs on stdout and stderr never corrupt the protocol.
- Both sides decode every message with strict schemas. An unknown version, method or field fails the run. Each side also checks its own outgoing messages, so a bug fails on the side that has it.
- A golden fixture pins each protocol version. Every branch carries the fixture, and its unit tests decode it, so a change to a published version fails on the branch that makes it.
- The test keeps every protocol version that a listed source speaks. A new version is a new schema table, not an edit of the old one.
- The test reads a source portal only through stable public getters: `REGISTRY`, `ROLLUP`, `UNDERLYING`, the frozen flag, the freeze archive and checkpoint, the owner where the portal has one, and token balances. Reading a getter does not build an old-version transaction.

## 8. Read paths after the freeze

After the freeze, users and third parties read the source chain in one of two ways. The tests run each source once for each path.

| Read path | When prod uses it | What the runner does at `capture` |
|---|---|---|
| Live source node | For about 30 days after the cutover, while prod keeps the v5 node and a v5 PXE running | Keeps its node running. Recovery and detection read the node. |
| Snapshot | After the source node stops | Captures a snapshot of the frozen chain, stops its node, verifies the snapshot, and serves it. Recovery and detection read only the snapshot. |

The live-node path runs every required scenario. The snapshot path runs the end-state checks and the one-proof deposit-SIPA scenarios of the source's first portal, because the other scenarios exercise nothing that differs by read path.

## 9. Cutover checks

![Cutover](./migration_tests/d8-cutover.png)

Aztec adds each new rollup version to the same governance Registry. The source portal and the destination portal therefore bind the same Registry. A non-owner can freeze the source portal only after the destination rollup becomes canonical. The per-PR tests make the destination rollup canonical by calling `addRollup` as the Registry owner. The real governance payload runs outside the per-PR tests.

The test checks on L1 that both portals bind the shared Registry, that the freeze happened, and that the freeze archive equals the archive that recovery reads, on either read path.

## 10. Source artifacts

![Artifacts](./migration_tests/d6-artifact.png)

A source keeps working after its own branch can no longer build. The artifact therefore holds everything the runner needs: the built tree, `node_modules`, Node, the old toolchain's `forge` and `solc`, and the CRS. The build starts from a clean worktree of the commit. It checks the staged runner from its own directory, with only the artifact's own tools on the environment. The file name holds the commit and the platform. A published artifact is never replaced.

The artifacts are assets of the private release `migration-sources`. In CI, the step "Fetch source artifacts" downloads each one with `gh release download` and the job's token into a cache, named by its digest. The tests check the sha256 of each copy against the source list and the manifest against the entry. They then start the runner with only the artifact's own environment, so a host toolchain cannot leak in.

## 11. Required scenarios

The test code defines the scenarios that each source must run: a table of recoveries for each migration kind, applied to each portal in the source entry. The list never comes from what a runner reports or from what a scenario produces. A checklist records each completed scenario, and the run fails if one is missing.

To add a scenario:
1. Add a row to the catalog in `migration-lib/src/scenarios.ts`.
2. Add the source-side support to the runner in the current code, so that the next release carries it.
3. Require the new kind only from sources whose runner supports it. An old artifact cannot gain a new kind.

## 12. The CI check

The tests run on every pull request, after the first artifact is published. Their CI check, `inter-rollup migration`, is required, with no bypass label and no retry. Draft pull requests run it only with the `ci-draft` label. A failure names the source, the scenario and the step, and CI uploads the log of every process.

A developer runs the tests locally with `migration/test.sh`.

## 13. What the next change costs

- **A v7 source (destination on Aztec v7):** run `migration-artifacts.yml` on the v6 release tag, then add one entry to `sources.json`. The v6 runner needs no new code, because the self-migration already runs the current code's runner on every pull request as a source of itself.
- **A destination on the portal factory:** replace the per-label deploy in `destinations.ts` with a reader of the factory's portals. The scenarios and the protocol do not change.

## 14. Limits

These limits are deliberate.

- L2 transaction proofs and epoch proofs are synthetic. Refund proofs are real and checked by the deployed verifiers.
- A test key stands in for enclave hardware. The signing code, request format and signing domain are the source's own.
- The per-PR tests shortcut the governance vote (section 9).
- Only the user can finalize a Sky-executor withdrawal, or the second step of an escrow withdrawal, that was in flight at the freeze. The tests do not cover those.
- A balance below the migration fees stays in the source. The tests do not yet cover an externally funded refund of it.
- Intra-rollup sources are not yet covered. Adding one needs a protocol version with an attach mode and a live withdrawal through the source enclave interface.
- The test sUSDS is a plain ERC20 with no yield, so its amounts are exact without fixing time.
- Each destination relayer worker names its own underlying as its manifest token. A worker watches the Balance conditions only of its manifest token's deposit tokens. A prod sUSDS label whose manifest token is DAI therefore does not sweep a sUSDS SIPA. The v6 sUSDS rollout needs a relayer change or a manifest token of sUSDS. The tests check the payout-token half of this: with prod's token, the default payout list drops a sUSDS recovery.
