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
- **Old code is real.** Each source runs from a self-contained artifact of its own released commit, pinned by its digest. The test never builds an old-version transaction or proof.
- **Destination code is production code.** The destination's rollup, portals, relayer policy and wallet flows are the production ones, with the exceptions in section 12.
- **Only production values cross.** The two versions run in separate processes. They exchange only L1 addresses, chain data, calldata and amounts, as in prod.

```mermaid
%%{init: {"flowchart": {"wrappingWidth": 400}}}%%
flowchart TB
    REL["Private artifact release<br/>one self-contained artifact per source"]
    LIST["Source list<br/>one entry per source"]
    subgraph CI["CI job: the inter-rollup migration tests, on every pull request"]
        direction TB
        S["Source runner process<br/>oxide v1 · Aztec v5<br/>its own released code"]
        T["Test process<br/>Aztec v6<br/>plays the destination"]
        L["Shared L1<br/>Aztec Registry · v5 rollup and portals<br/>v6 rollup and portals · relayer contracts"]
        S <-->|"migration protocol"| T
        S -->|"v5 transactions"| L
        T -->|"destination transactions"| L
    end
    REL -->|"download, check the pin"| S
    LIST -->|"which sources and pins"| T
    T --> RES["Result: pass, or a failure that names<br/>the source, the scenario and the step"]
    classDef purple fill:#e5dbff,stroke:#6741d9
    classDef orange fill:#ffe8cc,stroke:#d9480f
    classDef blue fill:#d0ebff,stroke:#1971c2
    classDef green fill:#d3f9d8,stroke:#2f9e44
    class REL,LIST purple
    class S orange
    class T blue
    class L green
```

## 2. Terms

- **Source:** a deployment that users migrate from. It is a supported old deployment, or the current code as the current-code source. The source list has one entry for each source.
- **Destination:** the deployment that users migrate to. The current code plays it.
- **Current code:** the code on the branch under test.
- **Current-code source:** the source entry that runs the current code as a source. Its run migrates the current code into a second copy of itself. It proves the current code's runner before this release becomes an old release.
- **Source runner:** a process that runs one source's code behind the migration protocol.
- **Scenario:** one user position in one portal, from seed to a spend on the destination. For example, frozen DAI notes.

## 3. Components

```mermaid
%%{init: {"flowchart": {"wrappingWidth": 400}}}%%
flowchart TB
    subgraph SRC["Source runner process (Aztec v5)"]
        direction TB
        S1["The release's own code<br/>reuses that release's e2e fixtures and clients"]
        S2["v5 node and PXE<br/>live-node read path"]
        S3["Snapshot service<br/>snapshot read path"]
        S4["Refund prover<br/>real proofs"]
        S5["Test TEE signer<br/>never leaves the runner"]
        S6["Artifact runtime<br/>the release's own toolchain"]
        S1 ~~~ S4
        S2 ~~~ S5
        S3 ~~~ S6
    end
    subgraph DST["Test process (Aztec v6): the destination"]
        direction TB
        D1["Test suite<br/>one test per scenario"]
        D2["Harness<br/>starts the runner, switches the Registry,<br/>deploys the destination portals"]
        D3["Destination rollup<br/>node · wallets · L2 broadcaster"]
        D4["Destination relayer<br/>production policy"]
        D5["Artifact check<br/>the artifact matches its pin"]
        D6["Scenario catalog and checklist<br/>the required scenarios come from test code"]
        D1 ~~~ D4
        D2 ~~~ D5
        D3 ~~~ D6
    end
    L1["Shared L1<br/>Aztec Registry, shared by both versions<br/>v5 rollup, canonical until the switch · v6 rollup, canonical after it<br/>v5 and v6 portals · underlying tokens: DAI, sUSDS<br/>relayer's L1 executor · SIPA factory<br/>migration executor and subsidy"]
    SRC <-->|"migration protocol"| DST
    SRC -->|"deploys v5, seeds funds,<br/>freezes as a non-owner"| L1
    DST -->|"deploys v6, switches the Registry,<br/>relays recoveries, claims, spends"| L1
    classDef orange fill:#ffe8cc,stroke:#d9480f
    classDef blue fill:#d0ebff,stroke:#1971c2
    classDef green fill:#d3f9d8,stroke:#2f9e44
    class SRC orange
    class DST blue
    class L1 green
```

| Part | Job |
|---|---|
| Source list | The supported sources. Each entry pins a commit and the digest of its artifact. The current-code source runs from the checkout under test, so it has no pin. |
| Protocol library | The versioned protocol, runner client and server, artifact checks, source-list schema and scenario catalog. It has no Oxide dependencies, so every branch carries the same copy. |
| Source runner | One release's source-side behavior. It reuses that release's e2e fixtures, clients and snapshot service. |
| Test harness | Starts the runner, switches the Registry, deploys the destination portals and, before the freeze, the migration executors. Names the step in each error. |
| Test suite | Runs every required scenario for each source and checks the end state. |
| Artifact build | Builds an artifact from a clean checkout of a commit. |
| CI workflows | Publish an artifact for each release tag and each test tag. Run the tests on pull requests. |

The test process owns the L1 and runs the destination. The source runner is a child process with its own runtime and Aztec SDK, because two Aztec SDK versions cannot share one process.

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
        B6["The Registry owner makes the switch,<br/>in place of the governance vote"]
        B7["A fresh non-owner account,<br/>sent by the v5 runner"]
        B8["The destination's production relayer,<br/>with the production profit policy"]
        B9["The destination rollup"]
        B10["A local L1, started by the test"]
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
    participant D as Destination (Aztec v6)
    participant S as Source runner (Aztec v5)
    participant L as Shared L1
    D->>S: 1 hello: protocol version, commit,<br/>Aztec version, what it can recover
    D->>S: 2 start and seed: the scenarios
    S->>L: deploy the v5 rollup and portals,<br/>put user funds in each state
    D->>L: 3 add the v6 rollup to the shared Registry and make it canonical,<br/>deploy the v6 portals and the migration executors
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

1. The test starts the L1 and the destination rollup. It starts the source runner from the pinned artifact. The test sends every request in the protocol version of the source entry (section 7). `hello` must report the pinned commit, the Aztec version, and every recovery that the source must run.
2. The runner deploys its rollup and portals on the shared L1 and seeds each required user position.
3. A non-owner freeze must fail while the source rollup is canonical. The test then adds the destination rollup to the shared Registry and makes it canonical. Aztec adds each new rollup version to this Registry, so both portals bind it. In prod, a governance vote makes the switch. In the tests, the Registry owner makes it. The test deploys the destination portals and the relayer's `OperationExecutor`. For each source portal that has a direct scenario, it deploys a `MigrationExecutor` to the destination portal of the same underlying. The test owns its migration subsidy, sets its config and funds it. Every migration subsidy pays in the first portal's underlying, as the production sUSDS subsidy pays in DAI. The destination does this before the freeze, so users can migrate directly from the freeze on.
4. The runner freezes each source portal from a fresh account.
5. While its node runs, the runner finds each user's frozen notes with its own PXE. On the current code, it also recovers each owner's withdrawals. It then sets up the read path that the run tests (section 8). Every later read of the source chain goes through that path.
6. The test checks on L1 that both portals bind the shared Registry, each source portal is frozen, and its freeze archive matches the frozen chain that recovery reads.
7. For each scenario, the destination wallet derives the user's destination SIPA. The runner builds the recovery calldata with real refund proofs. A refund pays the SIPA. A withdrawal pays the L1 address that its initiation committed to. For a direct scenario, the destination wallet derives only a recipient commitment. The test gives the runner an `executorCall`: the `MigrationExecutor` and a user payload that deposits under that commitment. The runner builds the refund with them and reports them back, and the test checks them.
8. The user broadcasts the calldata as an L1 operation on the destination. For a withdrawal, a third party broadcasts it. For a direct scenario, the operation targets the migration subsidy, which forwards the calldata to the source portal. The destination relayer runs it with its production policy. A direct scenario that also rewrites the name record does that first. The account's passkey signs one zero-fee user operation that writes the record and notifies L2. A second relayer with the profit floor off runs it, because it pays nothing. Its payout token is one that only this relayer accepts, so the relayer of the suite does not see it.
9. For a withdrawal, the user moves the funds to the SIPA. The user broadcasts the SIPA sweep as an L1 operation on the destination. The destination relayer runs the sweep into the destination portal. A direct scenario has no SIPA: the migration executor deposited into the destination portal in step 8. The user claims on the destination and spends a settled note.
10. The test checks the exact amounts, the empty source portals, and that every required scenario completed.

```mermaid
%%{init: {"flowchart": {"wrappingWidth": 400}}}%%
flowchart LR
    subgraph BEFORE["Before the switch"]
        direction TB
        R1["Aztec Registry<br/>canonical: v5 rollup"]
        P1["v5 portal<br/>bound to this Registry"]
        F1["A non-owner calls freeze:<br/>it reverts, because the v5 rollup is still canonical"]
        R1 ---|"binds"| P1
        P1 --> F1
    end
    subgraph AFTER["After the switch"]
        direction TB
        R2["Aztec Registry<br/>canonical: v6 rollup"]
        P2["v5 portal<br/>bound to this Registry"]
        Q2["v6 portal<br/>bound to this Registry"]
        F2["A non-owner freezes the v5 portal:<br/>it records the freeze archive"]
        RP["The read path: the live v5 node or a snapshot,<br/>at the freeze checkpoint"]
        C["The test checks on L1:<br/>both portals bind the same Registry, and the freeze<br/>archive equals the archive that recovery reads"]
        R2 ---|"binds"| P2
        R2 ---|"binds"| Q2
        P2 --> F2
        F2 --> C
        RP --> C
    end
    BEFORE -->|"the switch: in the tests, the Registry owner<br/>makes it in place of the governance vote"| AFTER
    classDef green fill:#d3f9d8,stroke:#2f9e44
    classDef orange fill:#ffe8cc,stroke:#d9480f
    classDef red fill:#ffe3e3,stroke:#c92a2a
    classDef blue fill:#d0ebff,stroke:#1971c2
    class R1,R2 green
    class P1,P2,F2,RP orange
    class F1 red
    class Q2,C blue
```

## 5. How user funds move

![User funds](./migration_tests/d4-user.png)

| Position at the freeze | Recovery | Who acts |
|---|---|---|
| Private notes | Frozen-notes refund. Many notes need more than one proof. | The user broadcasts. The destination relayer runs it. |
| Deposit in the frozen state, not claimed | Frozen-deposit refund | Same |
| Deposit after the frozen state | Unprocessed-deposit refund | Same |
| Plain withdrawal initiated before the freeze, not finalized | A third party finalizes it to the recipient that the initiation committed to. The user moves the funds on to the destination. | The destination relayer, then the user |
| Any refund above | Direct migration. The refund names `MigrationExecutor`, which deposits the amount minus the relayer tip into the destination portal under the user's recipient commitment. One L1 transaction, and no deposit address. | The user broadcasts. The destination relayer runs it through the migration subsidy. |

A direct migration does not use a SIPA. The migration subsidy pays the relayer, and the direct scenarios send a tip of 0. The path through a SIPA stays for a withdrawal in flight that committed to another executor, because the commitment of a withdrawal cannot change after its initiation.

For a direct scenario, the test checks these on L1: the source portal spent the refund, so a replay reverts. The migration executor deposited the full amount into the destination portal of the asset, with no tip and no sweep fee. The subsidy paid the relayer's `OperationExecutor` in its payout token, and its balance decreased by the same amount. The payout token can be another token than the asset: the sUSDS row pays in DAI. The test gets the gas that the subsidy priced back from each payment, and compares it with the gas of the L1 receipt. The priced gas must be at most 2,000 gas below the receipt gas, the same tolerance as the forge calibration of the subsidy, and at most 5,000 gas above it.

The test logs the receipt gas and the priced gas of each payment on a `migration-gas-offset` line. This line alone does not give the harness-to-chain offset that the ceiling tests of the subsidy use. The offset is the receipt gas minus the forge harness gas of the same flow and the refund verification gas. For a frozen-deposit refund that opens an Inbox bucket, `MigrationSubsidy.relayedExit.t.sol` logs these as `frozen deposit refund, new inbox bucket, tx gas` and `frozen deposit refund verification gas`. To see them, run `aztec-forge test --match-path test/periphery/migration/MigrationSubsidy.relayedExit.t.sol -vv` in `l1-contracts`.

The tests run the direct path only on refunds. A withdrawal in flight committed to the plain withdrawal executor at its initiation.

Every refund through a SIPA pays the destination SIPA the amount minus the relayer tip. The test checks this with the L1 transfer events, not with the runner's report. The SIPA sweep makes one deposit into the destination portal. The test checks the credited amount after the sweep fee.

## 6. Worked examples

These examples follow users through the v5 to v6 cutover. The amounts come from the scenario catalog. DAI has 18 decimals.

### 6.1 Alice: private notes at the freeze

```mermaid
%%{init: {"sequence": {"mirrorActors": false}}}%%
sequenceDiagram
    participant W as Alice's wallet<br/>test: v5 runner (v5 part)<br/>+ test process (v6 part)
    participant R as Relayer<br/>test: the destination's<br/>production relayer
    participant V5 as v5 rollup (frozen)<br/>test: the runner's<br/>live v5 node
    participant L as L1<br/>test: a local L1, run by the test<br/>v5 portal · v6 portal · SIPA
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

Alice holds 1,500 DAI in private notes on v5 when the portal freezes. She finds her notes with a v5 PXE, and her v6 wallet derives her deposit SIPA. v5 code builds the refund with a real proof: 1,480 DAI to the SIPA and a 20 DAI tip. The relayer runs it on the frozen v5 portal, then sweeps 1,480 DAI into the v6 portal. The v5 portal records the refund, so a replay reverts. After the 0.25 DAI deposit fee, Alice claims 1,479.75 DAI on v6 and spends it. The test checks each amount from the L1 transfer and deposit events.

### 6.2 Bob: a withdrawal in flight at the freeze

```mermaid
%%{init: {"sequence": {"mirrorActors": false}}}%%
sequenceDiagram
    participant W as Bob's wallet<br/>test: test process<br/>(holds his L1 key)
    participant R as Third party (relayer)<br/>test: the destination's<br/>production relayer, fed by the runner
    participant V5 as v5 rollup (frozen)<br/>test: the runner's<br/>live v5 node
    participant L as L1<br/>test: a local L1, run by the test<br/>v5 portal · v6 portal · SIPA
    participant V6 as v6 rollup<br/>test: the destination rollup
    Note over V5: Bob initiated a withdrawal of<br/>700 DAI to his L1 address<br/>before the freeze.<br/>Nobody finalized it.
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

Before the freeze, Bob initiated a withdrawal of 700 DAI on v5 to his L1 address, and nobody finalized it. On v5, the initiation transaction publishes the data that rebuilds a plain withdrawal. So a third party finalizes it on the frozen portal with no help from Bob: 677 DAI to Bob and a 23 DAI tip. Bob then migrates the 677 DAI like Alice and claims 676.75 DAI on v6. A second scan of the v5 chain must find nothing left to finalize.

The current code does not publish this data. Only the owner can decrypt it from the withdrawal's recovery events. So for the current-code source, the runner recovers each owner's withdrawals with the owner's keys before the node stops, and checks them against the frozen chain. The destination relayer still runs the call as the third party.

### 6.3 Carol: a named user

Carol has a registered name. She migrates like Alice, but into a metadata SIPA, not a deposit SIPA. Its sweep deposits into the v6 portal and also rewrites her name record through the `NamePortal`. Her 1,300 DAI refund pays 1,275 DAI to the SIPA, after a 25 DAI tip. After the 0.5 DAI sweep fee, she claims 1,274.50 DAI. The test checks the amount and the rewritten record.

## 7. The cross-version boundary

- The test and the runner exchange versioned messages between their processes. The runner's logs stay out of the message stream.
- Both sides decode every message with the protocol's schemas. An unknown version, method or params field fails the run. A result drops a field that the host does not know, so a newer runner can add an optional result field. Each side also checks its own outgoing messages, so a bug fails on the side that has it.
- A host outside this repo, such as a wallet's tests, can supply its own user, underlying token and TEE signer public keys. The runner holds no keys for that user, so the host's wallet finds and recovers the funds.
- Saved example messages for each protocol version are decoded on every branch. A published version must stay compatible with them.
- The test keeps every protocol version that a listed source speaks. A new version is a new schema table, not an edit of the old one.
- The source entry sets the protocol version: the pinned version, or the newest version for the current-code source. The test sends every request in this version, and the runner answers each request in the version of the request. A runner that does not speak the version fails the first request. The test does not send a parameter that the version does not have, so a direct scenario cannot run on a protocol 1 runner.
- The test reads a source portal only through public getters that every release keeps.

| Protocol | Adds |
|---|---|
| 1 | The methods `hello`, `start`, `seed`, `freeze`, `capture`, `detectWithdrawals`, `buildRecovery` and `shutdown`. A refund always pays through the plain withdrawal executor. |
| 2 | The optional `executorCall` parameter of `buildRecovery`: an executor and its user payload, in place of `recipient` and `relayerTip`. The relayer payload stays the runner's, and names `tipRecipient`. The result also reports the `executor` and the `userPayload` that the proofs commit to. It reports `recipient` and `relayerTip` only on the plain path. |

## 8. Read paths after the freeze

```mermaid
%%{init: {"flowchart": {"wrappingWidth": 400}}}%%
flowchart TB
    subgraph PROD["In production"]
        direction LR
        A1["Before the cutover<br/>v5 is canonical. Users hold funds on oxide v1."]
        A2["Governance switch<br/>v6 is added to the shared Registry<br/>and made canonical."]
        A3["Freeze<br/>Anyone freezes the v5 portal.<br/>It pins the last proven archive."]
        A4["About 30 days<br/>The v5 node and a v5 PXE stay live.<br/>Users and third parties recover."]
        A5["After the v5 node stops<br/>A snapshot of the frozen chain<br/>answers every read."]
        A1 --> A2 --> A3 --> A4 --> A5
    end
    subgraph TEST["In the migration tests: the step that reproduces each phase"]
        direction LR
        B1["start, seed<br/>the v5 runner deploys v5<br/>and puts funds in each state"]
        B2["The Registry owner makes the switch,<br/>in place of the governance vote"]
        B3["freeze<br/>a fresh non-owner account,<br/>only after the switch"]
        B4["capture, live node<br/>every recovery reads<br/>the runner's live v5 node"]
        B5["capture, snapshot<br/>capture, stop the node,<br/>verify, serve"]
        B1 --> B2 --> B3 --> B4 --> B5
    end
    PROD ~~~ TEST
    classDef orange fill:#ffe8cc,stroke:#d9480f
    classDef green fill:#d3f9d8,stroke:#2f9e44
    classDef purple fill:#e5dbff,stroke:#6741d9
    classDef blue fill:#d0ebff,stroke:#1971c2
    class A1,A4 orange
    class A2,A3 green
    class A5 purple
    class B1,B2,B3,B4,B5 blue
```

In prod, the source rollup stays canonical until governance adds the destination rollup to the shared Registry. After that, anyone can freeze the source portal, and every recovery proves against the freeze archive. Users and third parties then read the source chain in one of two ways. The tests run each source once for each way, as separate runs.

| Read path | When prod uses it | What the runner does at `capture` |
|---|---|---|
| Live source node | For about 30 days after the cutover, while prod keeps the source node and a source PXE running | Keeps its node running. Recovery and detection read the node. |
| Snapshot | After the source node stops | Captures a snapshot of the frozen chain, stops its node, verifies the snapshot, and serves it. Recovery and detection read only the snapshot. |

The live-node run runs every required scenario. The snapshot run runs the end-state checks and a subset of the scenarios. The other scenarios do not depend on the read path.

## 9. Source artifacts

```mermaid
%%{init: {"flowchart": {"wrappingWidth": 400}}}%%
flowchart TB
    subgraph PUB["Publish: once per release"]
        direction LR
        P1["A release tag, a test tag,<br/>or a manual run"] --> P2["Build from a clean<br/>checkout of the commit"] --> P3["Stage the runner with<br/>everything it needs to run"] --> P4["Start it from the<br/>staged tree with<br/>only its own environment"] --> P5["Asset in the private<br/>artifact release,<br/>never replaced"]
    end
    subgraph PIN["Pin: one reviewed change"]
        direction LR
        N1["Source list entry<br/>commit · Aztec version · protocol<br/>portals · artifact digest"] --> N2["Code review<br/>merges the entry"]
    end
    subgraph USE["Use: every test run"]
        direction LR
        U1["Download the artifact<br/>(the only network step)"] --> U2["Digest must equal<br/>the pinned value"] --> U3["Manifest must match:<br/>commit · version ·<br/>protocol · platform"] --> U4["Start the runner with<br/>only its own environment"] --> U5["The tests run every<br/>required scenario"]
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

An artifact holds everything a runner needs, so a source keeps working after its own branch can no longer build: the built code, its dependencies, and the old toolchain. The build starts from a clean checkout of the commit. The file name holds the commit and the platform, and a published artifact is never replaced.

The artifacts are assets of a private release. CI downloads each one into a cache named by its digest. The tests check its digest and manifest against the source entry, then start the runner with only the artifact's own environment, so no host toolchain leaks in.

To add the current release as a source of the next one, publish its artifact from its release tag and add one entry to the source list. Its runner needs no new code, because the current-code source already runs it on every pull request.

## 10. Required scenarios

The test code defines the scenarios that each source must run: a table of recoveries for each migration kind, applied to each portal in the source entry. The list never comes from what a runner reports. A checklist records each completed scenario, and the run fails if one is missing.

A row of the scenario catalog applies to every source of its migration kind whose protocol can build it. A pinned artifact cannot gain a new recovery kind or a new protocol version. A new kind therefore needs runner support in the current code and a new protocol version. Each row names how the funds reach the destination, and each path has a lowest protocol version. The protocol of a source comes from its source entry, so the list still does not come from what a runner reports.

| Path | Lowest protocol | Rows |
|---|---|---|
| Through a SIPA | 1 | Every row except the direct rows |
| Direct, through the `MigrationExecutor` | 2 | `frozen-notes-direct` (1,000 tokens, one note) and `frozen-notes-direct-record` (1,400 tokens, one note, after a record update) on the first portal only, and `frozen-deposit-direct` (800 tokens) on each portal, with a tip of 0. Every migration subsidy pays in the first portal's underlying. On the second portal, `susds-frozen-deposit-direct` migrates sUSDS while its subsidy pays in DAI, as in production. |

The pinned `oxide-v1-aztec-v5` source speaks protocol 1, so it runs only the SIPA rows. Its runner always builds a refund through the plain withdrawal executor, and its artifact cannot change. The direct rows apply to it only after a new artifact replaces its pin. That artifact must come from a commit on the v5 line: Aztec 5.2.0, with the same portal and circuits as the production v5 deployment. The commit must also have the protocol 2 runner support backported. An artifact of a current release is a v6 source, so it does not test the v5 to v6 migration. The current-code source, with the DAI and sUSDS portals, runs every row.

## 11. The CI check

The inter-rollup migration CI check is required on every pull request, with no bypass label and no retry. Draft pull requests run it only with the `ci-draft` label. CI runs each source and read path in its own job, and the check fails unless every job passed. A failure names the source, the scenario and the step, and CI uploads the log of every process.

A developer can run the same tests locally with one script.

## 12. Limits

- L2 transaction proofs and epoch proofs are synthetic. Refund proofs are real and checked by the deployed verifiers.
- A test key stands in for enclave hardware. The signing code, request format and signing domain are the source's own.
- The tests replace the governance vote with a switch by the Registry owner.
- The direct migration path runs only from sources that speak protocol 2. Today this is only the current-code source.
- A record update pays the relayer nothing, so a relayer with the profit floor off runs it, as on mainnet. The ClaimFPC is not in this repository, so the tests do not cover the sponsored transaction of the record update or the rail that its notification opens. A test contract consumes the notification in place of the gate of that rail.
- The tests finalize only plain withdrawals that were in flight at the freeze. Any caller can finalize a Sky-executor withdrawal or run an escrow's second step, but only with data that the user keeps. A Sky escrow cannot run its second step after the freeze, because it deposits into the frozen portal. Only its recovery account can then recover the funds.
- A balance below the migration fees stays in the source. The tests do not cover an externally funded refund of it.
- Intra-rollup sources, on the destination's own rollup, are not covered. Adding one needs a protocol version with an attach mode and a live withdrawal through the source enclave interface.
- The test tokens are plain ERC20s, and each relayer worker watches its own portal's underlying. On mainnet, the relayer watches only DAI, USDC and USDT deposits, so it does not sweep a sUSDS SIPA. The tests do not cover that.
- The test sUSDS has no yield, so its amounts are exact without fixing time.
