# Inter-rollup migration tests

The inter-rollup migration tests prove on every pull request that user funds move from each source to the code under test. Each source runs its own released code against the current code on one shared L1. The test freezes the source as a real cutover does, recovers the seeded funds, and spends them on the destination.

## Contents

- [1. Summary](#1-summary)
- [2. Terms](#2-terms)
- [3. Components](#3-components)
- [4. One run, step by step](#4-one-run-step-by-step)
- [5. How user funds move](#5-how-user-funds-move)
- [6. Worked examples](#6-worked-examples)
- [7. The cross-version boundary](#7-the-cross-version-boundary)
- [8. Read paths after the freeze](#8-read-paths-after-the-freeze)
- [9. Source artifacts](#9-source-artifacts)
- [10. Required scenarios](#10-required-scenarios)
- [11. The CI check](#11-the-ci-check)
- [12. Limits](#12-limits)

## 1. Summary

An Oxide upgrade to a new Aztec rollup version freezes the old Oxide portal. Users then recover their funds from the frozen portal and move them to the new deployment. A bug in either path strands user funds. The tests catch that bug before a cutover.

The tests have three properties:
- **Old code is real.** Each source runs from a self-contained artifact of its own released commit, pinned by sha256. The test never builds an old-version transaction or proof.
- **Destination code is production code.** The destination's rollup, portals, relayer policy and wallet flows are the production ones, with the exceptions in section 12.
- **Only production values cross.** The two versions run in separate processes. They exchange only L1 addresses, chain data, calldata and amounts, as in prod.

![The tests at a glance](./migration_tests/d1-overview.png)

## 2. Terms

- **Source:** a deployment that users migrate from. It is a supported old deployment, or the current code as the current-code source. `migration/sources.json` has one entry for each source.
- **Destination:** the deployment that users migrate to. The current code plays it.
- **Current code:** the code on the branch under test.
- **Current-code source:** the source entry `current-code`, which runs the current code as a source. Its run migrates the current code into a second copy of itself. It proves the current code's runner before this release becomes an old release.
- **Source runner:** a process that runs one source's code behind the migration protocol.
- **Scenario:** one user position in one portal, from seed to a spend on the destination. For example, `dai-frozen-notes`.

## 3. Components

![Components](./migration_tests/d2-components.png)

| Part | Path | Job |
|---|---|---|
| Source list | `migration/sources.json` | The supported sources. Each entry pins a commit and an artifact sha256. The current-code source has `fromCheckout` in place of a pin. |
| Protocol library | `yarn-project/migration-lib` | The versioned protocol, runner client and server, artifact checks, source-list schema and scenario catalog. It depends only on zod, so every branch carries the same copy. |
| Source runner | `yarn-project/end-to-end/src/migration_runner` | One release's source-side behavior. It reuses that release's e2e fixtures, clients and snapshot service. |
| Test harness | `yarn-project/end-to-end/src/test_utils/inter_rollup` | Starts the runner, switches the Registry, deploys the destination portals, and names the step in each error. |
| Test suite | `yarn-project/end-to-end/src/inter_rollup.migration.ts`, `migration/test.sh` | Runs every required scenario for each source and checks the end state. |
| Artifact scripts | `migration/build-source-artifact.sh`, `migration/stage-source-artifact.sh` | Build an artifact from a clean checkout of a commit. |
| Workflows | `migration-artifacts.yml`, `ci-e2e.yml` | Publish artifacts for `prod/v*` and `migration-test/*` tags. Run the tests on pull requests. |

The test process owns anvil and runs the destination. The source runner is a child process with its own Node, Aztec SDK and toolchain binaries. Two Aztec SDK versions cannot share one process, because native socket names collide and classes fail `instanceof` across versions.

```mermaid
%%{init: {"flowchart": {"wrappingWidth": 400}}}%%
flowchart LR
    subgraph PROD["In production"]
        A1["A user's v5 wallet<br/>(v5 PXE on the v5 node)"]
        A2["A user's v6 wallet"]
        A3["v5 rollup and node<br/>(live about 30 days)"]
        A4["Snapshot service<br/>(after the node stops)"]
        A5["v5 enclave fleet"]
        A6["Aztec governance"]
        A7["Whoever freezes the portal"]
        A8["The relayer"]
        A9["v6 rollup"]
        A10["Ethereum L1"]
    end
    subgraph TEST["In the migration tests"]
        B1["v5 runner: v5 wallet code and PXE,<br/>from the pinned v5 artifact"]
        B2["Test process: derives SIPAs, broadcasts,<br/>claims and spends with v6 code"]
        B3["v5 runner's in-process v5 node<br/>(the live-node read path)"]
        B4["v5 runner's snapshot of the frozen<br/>chain (the snapshot read path)"]
        B5["Test signer inside the v5 runner,<br/>with v5 signing code"]
        B6["The test calls addRollup as the<br/>Registry owner (per-PR shortcut)"]
        B7["A fresh non-owner account,<br/>sent by the v5 runner"]
        B8["The destination's production relayer,<br/>with the production profit policy"]
        B9["The destination rollup"]
        B10["anvil, started by the test"]
    end
    A1 --> B1
    A2 --> B2
    A3 --> B3
    A4 --> B4
    A5 --> B5
    A6 --> B6
    A7 --> B7
    A8 --> B8
    A9 --> B9
    A10 --> B10
    classDef yellow fill:#fff3bf,stroke:#f08c00
    classDef orange fill:#ffe8cc,stroke:#d9480f
    classDef purple fill:#e5dbff,stroke:#6741d9
    classDef green fill:#d3f9d8,stroke:#2f9e44
    classDef blue fill:#d0ebff,stroke:#1971c2
    classDef plain fill:#fff,stroke:#495057
    class A1,A2 yellow
    class A3,A5,B1,B3,B4,B5,B7 orange
    class A4 purple
    class A6,A10,B10 green
    class A8,A9,B2,B6,B8,B9 blue
    class A7 plain
```

Orange: v5 code in the v5 runner process. Blue: current (v6) code in the test process. Green: L1.

The runner plays everything that runs source code: the users' source wallets, the source node or its snapshot, and the source enclave signer. The test process plays everything that runs destination code: the users' destination wallets, the destination rollup and the production relayer.

## 4. One run, step by step

```mermaid
%%{init: {"sequence": {"mirrorActors": false}}}%%
sequenceDiagram
    participant D as Destination (jest, Aztec v6)
    participant S as Source runner (Aztec v5)
    participant L as Shared L1 (anvil)
    D->>S: 1 hello: protocol version, commit,<br/>Aztec version, what it can recover
    D->>S: 2 start and seed: the scenarios
    S->>L: deploy the v5 rollup and portals,<br/>put user funds in each state
    D->>L: 3 add the v6 rollup to the shared Registry and make it canonical
    D->>S: 4 freeze
    S->>L: a non-owner freezes<br/>each v5 portal
    D->>S: 5 capture
    Note right of S: find notes with the v5 PXE, read the frozen<br/>archive, set up the read path: the live<br/>node, or a snapshot (then stop the node)
    D->>L: 6 read on L1: Registry bindings, frozen flag,<br/>freeze archive = the archive recovery reads
    D->>S: 7 build a recovery to the destination SIPA, with a tip
    S-->>D: calldata with a real refund proof
    D->>L: 8 the destination relayer runs the call: the v5 portal pays the SIPA
    D->>L: 9 the destination relayer sweeps the SIPA into the v6 portal,<br/>the user claims on the destination and spends a settled note
    Note over D,S: 10 check exact amounts, the empty source portals,<br/>and that every required scenario completed
```

1. The test starts anvil and the destination rollup. It starts the source runner from the pinned artifact. `hello` must report the pinned commit, the Aztec version, a protocol version that the test speaks, and every recovery that the source must run.
2. The runner deploys its rollup and portals on the shared L1 and seeds each required user position.
3. A non-owner freeze must fail while the source rollup is canonical. The test then adds the destination rollup to the shared Registry and makes it canonical. Aztec adds each new rollup version to this Registry, so both portals bind it. In prod, a governance vote makes the switch. The per-PR tests call `addRollup` as the Registry owner.
4. The runner freezes each source portal from a fresh account.
5. While its node runs, the runner finds each user's frozen notes with its own PXE. On the current code, it also recovers each owner's withdrawals. It then sets up the read path that the run tests (section 8). Every later read of the source chain goes through that path.
6. The test checks on L1 that both portals bind the shared Registry, each source portal is frozen, and its freeze archive matches the frozen chain that recovery reads.
7. For each scenario, the destination wallet derives the user's destination SIPA. The runner builds the recovery calldata with real refund proofs. A refund pays the SIPA. A withdrawal pays the L1 address that its burn committed to.
8. The user broadcasts the calldata as an L1 operation on the destination. For a withdrawal, a third party broadcasts it. The destination relayer runs it with its production policy.
9. For a withdrawal, the user moves the funds to the SIPA. The user broadcasts the SIPA sweep as an L1 operation on the destination. The destination relayer runs the sweep into the destination portal. The user claims on the destination and spends a settled note.
10. The test checks the exact amounts, the empty source portals, and that every required scenario completed.

![Cutover](./migration_tests/d8-cutover.png)

## 5. How user funds move

![User funds](./migration_tests/d4-user.png)

| Position at the freeze | Recovery | Who acts |
|---|---|---|
| Private notes | Frozen-notes refund. More than ten notes need more than one proof. | The user broadcasts. The destination relayer runs it. |
| Deposit in the frozen state, not claimed | Frozen-deposit refund | Same |
| Deposit after the frozen state | Unprocessed-deposit refund | Same |
| Plain withdrawal burned before the freeze, not finalized | A third party settles it to the burn's recipient. The user moves the funds on to the destination. | The destination relayer, then the user |

Every refund pays the destination SIPA the amount minus the relayer tip. The test checks this with the L1 `Transfer` events, not with the runner's report. The SIPA sweep makes one deposit into the destination portal. The test checks the credited amount after the sweep fee.

## 6. Worked examples

These examples follow users through the v5 to v6 cutover. The amounts come from the scenario catalog. DAI has 18 decimals.

### 6.1 Alice: private notes at the freeze

```mermaid
%%{init: {"sequence": {"mirrorActors": false}}}%%
sequenceDiagram
    participant W as Alice's wallet<br/>test: v5 runner (v5 part)<br/>+ test process (v6 part)
    participant R as Relayer<br/>test: the destination's<br/>production relayer
    participant V5 as v5 rollup (frozen)<br/>test: the runner's<br/>live v5 node
    participant L as L1<br/>test: anvil, run by the test<br/>v5 portal · v6 portal · SIPA
    participant V6 as v6 rollup<br/>test: the destination rollup
    Note over V5: Alice: 1,500 DAI in<br/>private notes on v5
    Note over L: v5 portal frozen<br/>at archive A
    W->>V5: 1 her v5 PXE finds her notes<br/>in archive A
    W->>V6: 2 her v6 wallet derives her deposit SIPA
    Note over W: 3 v5 code builds the<br/>refund, real proof:<br/>1,480 to the SIPA, 20 tip
    W->>V6: 4 broadcast the refund as an L1 operation
    V6->>R: 5 the relayer finds it
    R->>L: 6 run the refund on the v5 portal:<br/>proof checked#59; 1,480 to the SIPA,<br/>20 tip to the relayer
    W->>V6: 7 broadcast the SIPA sweep
    R->>L: 8 sweep: 1,480 into the v6 portal<br/>(0.25 DAI deposit fee)
    L->>V6: 9 deposit message
    Note over V6: 10 Alice claims<br/>1,479.75 DAI and<br/>spends a settled note
```

Alice holds 1,500 DAI in private notes on v5 when the portal freezes. She finds her notes with a v5 PXE, and her v6 wallet derives her deposit SIPA. v5 code builds the refund with a real proof: 1,480 DAI to the SIPA and a 20 DAI tip. The relayer runs it on the frozen v5 portal, then sweeps 1,480 DAI into the v6 portal. The v5 portal records the refund, so a replay reverts. After the 0.25 DAI deposit fee, Alice claims 1,479.75 DAI on v6 and spends it. The test checks each amount from the L1 `Transfer` and `Deposit` events.

### 6.2 Bob: a withdrawal in flight at the freeze

```mermaid
%%{init: {"sequence": {"mirrorActors": false}}}%%
sequenceDiagram
    participant W as Bob's wallet<br/>test: test process<br/>(holds his L1 key)
    participant R as Third party (relayer)<br/>test: the destination's<br/>production relayer, fed by the runner
    participant V5 as v5 rollup (frozen)<br/>test: the runner's<br/>live v5 node
    participant L as L1<br/>test: anvil, run by the test<br/>v5 portal · v6 portal · SIPA
    participant V6 as v6 rollup<br/>test: the destination rollup
    Note over V5: Bob burned 700 DAI to his<br/>L1 address before the freeze.<br/>Nobody finalized it.
    Note over L: v5 portal frozen<br/>at archive A
    R->>V5: 1 scan the v5 chain: find Bob's<br/>published plain withdrawal
    Note over R: 2 v5 code builds the<br/>withdraw call. No user,<br/>no source relayer.
    R->>L: 3 run it on the frozen v5 portal:<br/>677 to Bob's L1 address,<br/>23 tip to the relayer
    W->>V6: 4 his v6 wallet derives his deposit SIPA
    W->>L: 5 Bob sends 677 DAI to the SIPA
    W->>V6: 6 broadcast the SIPA sweep
    R->>L: 7 sweep: 677 into the v6 portal<br/>(0.25 DAI deposit fee)
    L->>V6: 8 deposit message
    Note over V6: 9 Bob claims<br/>676.75 DAI and<br/>spends a settled note
```

Before the freeze, Bob burned 700 DAI on v5 to his L1 address, and nobody finalized the withdrawal. On v5, the burn transaction publishes the data that rebuilds a plain withdrawal. So a third party settles it on the frozen portal with no help from Bob: 677 DAI to Bob and a 23 DAI tip. Bob then migrates the 677 DAI like Alice and claims 676.75 DAI on v6. A second scan of the v5 chain must find nothing left to settle.

The current code does not publish this data. Only the owner can decrypt it from the withdrawal's recovery events. So for the current-code source, the runner recovers each owner's withdrawals with the owner's keys before the node stops, and checks them against the frozen chain. The destination relayer still runs the call as the third party.

### 6.3 Carol: a named user

Carol has a registered name. She migrates like Alice, but into an `UpdateMetadataSIPA`, not a deposit SIPA. Its sweep deposits into the v6 portal and also rewrites her name record through `NamePortal`. Her 1,300 DAI refund pays 1,275 DAI to the SIPA, after a 25 DAI tip. After the 0.5 DAI sweep fee, she claims 1,274.50 DAI. The test checks the amount and the rewritten record.

## 7. The cross-version boundary

![Protocol](./migration_tests/d5-protocol.png)

- One JSON object per line. The test writes requests to the runner's stdin. The runner writes responses to file descriptor 3, so its logs on stdout and stderr never corrupt the protocol.
- Both sides decode every message with the protocol's schemas. An unknown version, method or params field fails the run. A result drops a field that the host does not know, so a newer runner can add an optional result field. Each side also checks its own outgoing messages, so a bug fails on the side that has it.
- A host outside this repo, such as a wallet's tests, can supply its own user, underlying token and TEE signer public keys. The runner holds no keys for that user, so the host's wallet finds and recovers the funds.
- A golden fixture holds representative messages for each protocol version, and every branch decodes it in its unit tests. A published schema must stay compatible with it.
- The test keeps every protocol version that a listed source speaks. A new version is a new schema table, not an edit of the old one.
- The test reads a source portal only through stable public getters: `REGISTRY`, `ROLLUP`, `UNDERLYING`, the frozen flag, the freeze archive and checkpoint, the owner where the portal has one, and token balances.

## 8. Read paths after the freeze

![Cutover timeline](./migration_tests/d9-timeline.png)

In prod, the source rollup stays canonical until governance adds the destination rollup to the shared Registry. After that, anyone can freeze the source portal, and every recovery proves against the freeze archive. Users and third parties then read the source chain in one of two ways. The tests run each source once for each way, as separate runs.

| Read path | When prod uses it | What the runner does at `capture` |
|---|---|---|
| Live source node | For about 30 days after the cutover, while prod keeps the source node and a source PXE running | Keeps its node running. Recovery and detection read the node. |
| Snapshot | After the source node stops | Captures a snapshot of the frozen chain, stops its node, verifies the snapshot, and serves it. Recovery and detection read only the snapshot. |

The live-node run runs every required scenario. The snapshot run runs the end-state checks and the one-proof deposit-SIPA scenarios of the source's first portal. The other scenarios do not depend on the read path.

## 9. Source artifacts

```mermaid
%%{init: {"flowchart": {"wrappingWidth": 400}}}%%
flowchart TB
    subgraph PUB["Publish: once per release"]
        direction LR
        P1["Tag prod/v* or<br/>migration-test/*,<br/>or a manual run"] --> P2["Clean worktree<br/>at the commit<br/>./bootstrap.sh"] --> P3["Stage the runner with<br/>Node, forge, solc, CRS"] --> P4["Start it from the<br/>staged tree with<br/>only its own env"] --> P5["Asset in the private<br/>release migration-sources<br/>never replaced"]
    end
    subgraph PIN["Pin: one reviewed change"]
        direction LR
        N1["migration/sources.json entry<br/>id · kind · commit · Aztec version<br/>protocol · portals · file · sha256"] --> N2["Code review<br/>merges the entry"]
    end
    subgraph USE["Use: every test run"]
        direction LR
        U1["CI: gh release download<br/>(only network step)"] --> U2["sha256 must equal<br/>the pinned value"] --> U3["Manifest must match:<br/>commit · version ·<br/>protocol · platform"] --> U4["Start the runner with<br/>only its own env"] --> U5["The tests run every<br/>required scenario"]
    end
    PUB -.-> PIN -.-> USE
    classDef purple fill:#e5dbff,stroke:#6741d9
    classDef red fill:#ffe3e3,stroke:#c92a2a
    classDef orange fill:#ffe8cc,stroke:#d9480f
    classDef blue fill:#d0ebff,stroke:#1971c2
    class P5,N1 purple
    class U2,U3 red
    class U4 orange
    class U5 blue
```

An artifact holds everything a runner needs, so a source keeps working after its own branch can no longer build: the built tree, `node_modules`, Node, the old toolchain's `forge` and `solc`, and the CRS. The build starts from a clean worktree of the commit. The file name holds the commit and the platform, and a published artifact is never replaced.

The artifacts are assets of the private release `migration-sources`. CI downloads each one into a cache named by its digest. The tests check its sha256 and manifest against the source entry, then start the runner with only the artifact's own environment, so no host toolchain leaks in.

To add the current release as a source of the next one, run `migration-artifacts.yml` on its release tag and add one entry to `sources.json`. Its runner needs no new code, because the current-code source already runs it on every pull request.

## 10. Required scenarios

The test code defines the scenarios that each source must run: a table of recoveries for each migration kind, applied to each portal in the source entry. The list never comes from what a runner reports. A checklist records each completed scenario, and the run fails if one is missing.

A catalog row in `migration-lib/src/scenarios.ts` applies to every source of its migration kind. A pinned artifact cannot gain a new recovery kind. A new kind therefore needs runner support in the current code, a new protocol version, and a way to require it only from sources that support it. The catalog has no such filter yet.

## 11. The CI check

The CI check `inter-rollup migration` is required on every pull request, with no bypass label and no retry. Draft pull requests run it only with the `ci-draft` label. CI runs each source and read path in its own job, and the check fails unless every job passed. A failure names the source, the scenario and the step, and CI uploads the log of every process.

A developer runs the tests locally with `migration/test.sh`.

## 12. Limits

- L2 transaction proofs and epoch proofs are synthetic. Refund proofs are real and checked by the deployed verifiers.
- A test key stands in for enclave hardware. The signing code, request format and signing domain are the source's own.
- The per-PR tests replace the governance vote with an `addRollup` call as the Registry owner.
- The tests settle only plain withdrawals that were in flight at the freeze. Any caller can settle a Sky-executor withdrawal or run an escrow's second step, but only with data that the user keeps. A Sky escrow cannot run its second step after the freeze, because it deposits into the frozen portal. Only its recovery account can then recover the funds.
- A balance below the migration fees stays in the source. The tests do not cover an externally funded refund of it.
- Intra-rollup sources, on the destination's own rollup, are not covered. Adding one needs a protocol version with an attach mode and a live withdrawal through the source enclave interface.
- The test tokens are plain ERC20s, and each relayer worker watches its own portal's underlying. On mainnet, the relayer watches only DAI, USDC and USDT deposits (`depositTokensFor`), so it does not sweep a sUSDS SIPA. The tests do not cover that.
- The test sUSDS has no yield, so its amounts are exact without fixing time.
