# Deployment composer

Status: implemented 2026-09-30 as `compose_deployment`
([compose_deployment.ts](../tools/deploy/src/compose_deployment.ts)) and the
[`deployment-compose.yml`](../.github/workflows/deployment-compose.yml)
workflow, and moved to the common unit record shape on 2026-10-01
([unit workflow contracts](deployment-workflow-contracts.md#one-record-shape)).
[Decisions](#decisions) records the choices made for the first version.

The composer turns unit receipts into one **deployment entry**. Its input is a
deployment ID, a deployment type, and one receipt reference for each part
that type requires.
It validates that the receipts form one working deployment, and then it
publishes the entry. Unit workflows publish receipts, but they never decide
that a deployment is live
([workflow contracts](deployment-workflow-contracts.md)); the composer is the
stage that makes that decision.

An entry describes one Portal and the parts that make it usable. It is keyed
by its deployment ID (`dep-vN`), not by its bridge, so several entries
can share a bridge: for example, one per fleet, or a bridge-only entry next
to a full one. The entry is a unit like the others: its anchor is the
bridge's identity, and its `requires` pins the exact revision of every part
it composes.

## Deployment types

The types nest. Each type adds one chosen receipt, and that receipt brings
further records with it through its references.

| Type | Receipts chosen | Records reached through references | Evidence that exists only on chain |
| --- | --- | --- | --- |
| `oxide-bridge` | core, fleet | bridge seed and L2 token artifact (from core); host release, registrar and router records (from fleet) | PCR0 approval |
| `oxide-relayed` | the above, plus a relayer | channel (from relayer) | none |
| `oxide-full` | the above, plus a name stack | provisioned receipt, image record, bootstrap record (from name stack) | none |

The composer rejects a request whose receipts don't exactly match the type.
For example, `oxide-bridge` with a relayer reference is rejected.

## Checks

A failed **error** stops composition. A **warning** is recorded in the
entry's `warnings` field, and the entry is still published. Checks marked
*live* read chain or service state at compose time. All other checks read
only catalog records.

Several of these checks already run inside the unit workflows. The composer
repeats them for two reasons. First, it chooses the whole set at once, and a
unit can publish a new revision after a dependent receipt pinned an old one.
Second, live state changes after a receipt is written.

A **dependency check** compares what a unit recorded in `requires.<role>`
with the revision the request chose. For an `exact` pin the revision must be
the recorded one; for an `identity` pin it must have the recorded kind, ID
and `anchorSha256`, so any revision of the same unit serves.

### `oxide-bridge`

**Errors:**

1. **Core receipt:** it is fetched by `{path, sha256}` with a matching hash,
   and it parses as a bridge record: stage `core`, a checkpointed L2 token,
   an initialized Portal, every field in
   [Receipt additions](#receipt-additions), and an `anchorSha256` that
   recomputes from the receipt's fixed fields. The core's chain ID, genesis
   hash, rollup and rollup version are the environment's `chain` in
   `deployments/environments/<environment>.json`.
2. **Core revision:** the core reference is the bridge's `current.json`
   revision. Every revision of a bridge has the same Portal and fixed fields
   ([Core revisions](#core-revisions)), so the bridge ID and the Portal stay
   one-to-one.
3. **Fleet receipt:** it has a matching hash and `readiness.ready`, and its
   `requires.core` (an identity pin) is satisfied by the entry's bridge. A
   fleet keeps the revision its host release was built with.
4. **Fleet revision:** the fleet reference is that fleet's `current.json`
   revision.
5. **Host release:** the host release named by the fleet records this bridge
   as its `requires.core` (identity), and it was built for this Portal,
   chain, token and rollup version (`requireHostBridge`).
6. **Service records:** the registrar and router records named by the fleet
   exist, and their images are the images the fleet applied.
7. *Live* **Portal:** its code hash equals `core.portalDeployment.codeHash`,
   `$initialized` is true, and `$l2Portal` is the token. The Portal's
   getters match the seed's underlying and the environment chain's
   Registry, Rollup, Inbox and Outbox.
   Its CertManager, NitroValidator and three refund verifier getters match
   the core receipt. The L2 token is live and points at the Portal. The
   periphery the revision names runs the code its `peripheryDeployment`
   recorded: the executor's and prover subsidy's `PORTAL()` is the Portal,
   and the withdrawal subsidy's `EXECUTOR()` is the executor.
8. *Live* **PCR0:** `keccak(host PCR0)` is approved on the Portal and is not
   the debug PCR0. Approval is add-only, so once this passes it keeps
   passing.
9. *Live* **Fleet readiness:** `verify_tee_fleet.sh` passes. The router
   responds, and a host from this host release is READY and registered on
   the Portal.

**Warnings:**

- *Live* `portal-frozen`: `$frozen` is true. The entry stays published
  because users reclaim frozen funds through the Portal's refund functions.
- *Live* `rollup-not-canonical`: the Registry's canonical rollup is no longer
  this Portal's rollup, so anyone can now freeze the Portal.

The composer also records the current Portal owner in `portalOwner`. It is
not a check.

### `oxide-relayed`

Every `oxide-bridge` check applies, plus the following.

**Errors:**

10. **Channel receipt:** the channel the relayer's `requires.channel` names
    has a matching hash, stage `verified`, and the entry's environment. Its
    chain ID, genesis hash, rollup and rollup version are the environment
    chain's. A channel belongs to its chain, not to a bridge, so several
    bridges can share one.
11. **Relayer receipt:** it has a matching hash, stage `verified` and
    `readiness.submission`. Its `requires.core` (an exact pin) is the
    entry's core revision, because the relayer runs on its periphery
    addresses, and its runtime Portal is the entry's Portal.
12. **Relayer revision:** the relayer reference is that relayer's
    `current.json` revision.
13. **Relayer's fleet:** the relayer's `requires.fleet` (identity) is
    satisfied by the entry's fleet, and the fleet revision the relayer was
    built with has the current fleet's `outputs.services.router_url`. The
    relayer takes its enclave URL from that field.
14. *Live* **Channel contracts:** the executor's code hash equals the
    receipt's, and the Broadcaster is visible at the checkpointed tip.
15. *Live* **Relayer running:** `relayer_check … submission` passes. That
    means submission is enabled and the cursor is fresh.

**Warnings:**

- *Live* `relayer-signer-low-balance`: the L1 balance of the relayer
  receipt's `signerAddress` is below the composer's minimum.

### `oxide-full`

Every `oxide-relayed` check applies, plus the following.

**Errors:**

16. **Name-stack receipt:** it has a matching hash, stage `activated`, and is
    that name stack's `current.json` revision. The provisioned revision it
    names in `provisioned` belongs to the same name stack, and its
    `contracts.portalAddress` is the Portal.
17. **Name-stack dependencies:** the name stack's `requires.core` (identity)
    is satisfied by the entry's bridge, and its `requires.channel`
    (identity) by the relayer's channel.
18. **Name-stack relayer:** the name stack's `requires.relayer` (identity)
    is satisfied by the entry's relayer, so a redeployed relayer on the same
    ID still serves. The name stack does not name a host release. The PCR0
    check runs against the fleet's host (check 8).
19. *Live* **Name-stack contracts:** `NameRegistry.resolver()` is the name
    stack's Resolver. `RegistrationController.NAME_PORTAL()` and
    `ENTRY_POINT()` match the provisioned receipt. The deposit and
    registration SIPA implementations are still blessed for this Portal.
20. *Live* **Name-stack services:** the public gateway returns a proof that
    the Resolver accepts, and the watcher instance is running.

## Entry shape

The entry is flat. Every field is a scalar, except `warnings`, which is a
list of codes. The entry carries no receipt references: the record that
wraps it does ([Revisions](#revisions)). The composer fetches
the chosen receipts and every record they reference, and parses them into the
type's full list of fields. It reads receipts and live state only, never
Etherplan state or Terraform outputs directly. Every field therefore comes
from a receipt, the request, a live read or a constant.

An `oxide-full` entry looks like this. Every type has the fields from
`deploymentId` through `enclaveUrl`. `oxide-relayed` adds the fields from
`operationExecutor` through `relayerAddress`, and `oxide-full` adds the rest.

```json
{
  "deploymentId": "dep-v8",
  "bridgeId": "brg-v8",
  "deploymentType": "oxide-full",
  "warnings": [],
  "gitSha": "…",
  "deployedAt": "…",
  "updatedAt": "…",
  "chainId": "11155111",
  "token": "0x…",
  "portal": "0x…",
  "portalOwner": "0x…",
  "l2Token": "0x…",
  "rollupVersion": "…",
  "certManager": "0x…",
  "nitroValidator": "0x…",
  "fpcFunder": "0x…",
  "fpcBeneficiary": "0x…",
  "fpcBeneficiarySalt": "0x…",
  "proverSubsidy": "0x…",
  "withdrawalSubsidy": "0x…",
  "plainWithdrawalExecutor": "0x…",
  "firstProverProofSubmitter": "0x…",
  "frozenNotesRefundVerifier": "0x…",
  "frozenDepositRefundVerifier": "0x…",
  "unprocessedDepositRefundVerifier": "0x…",
  "frozenNotesRefundVkSha256": "…",
  "frozenDepositRefundVkSha256": "…",
  "unprocessedDepositRefundVkSha256": "…",
  "pcr0": "…",
  "enclaveUrl": "https://…/rpc",
  "operationExecutor": "0x…",
  "l2Broadcaster": "0x…",
  "withdrawalProtocol": "l1-operation",
  "relayerAddress": "0x…",
  "nameRegistry": "0x…",
  "accountMetadataRegistry": "0x…",
  "registrationController": "0x…",
  "namePortal": "0x…",
  "sipaFactory": "0x…",
  "depositSIPAImplementation": "0x…",
  "registrationSIPAImplementation": "0x…",
  "updateMetadataSIPAImplementation": "0x…",
  "depositSubsidy": "0x…",
  "sipaResolver": "0x…",
  "resolverProofVerifier": "0x…",
  "zkTranscriptLib": "0x…",
  "accountFactory": "0x…",
  "entryPoint": "0x4337084d9e255ff0702461cf8895ce9e3b5ff108",
  "paymaster": "0x0000000000000000000000000000000000000000",
  "resolverGatewayUrl": "https://…/{sender}/{data}.json",
  "resolverOperator": "0x…",
  "ensDomain": "",
  "ensNode": "",
  "accountServiceUrl": ""
}
```

### Every type

| Field | Source |
| --- | --- |
| `deploymentId` | Request; see decision 1 |
| `bridgeId` | Core `id` |
| `deploymentType` | Request |
| `warnings` | Checks |
| `gitSha` | The composer's source commit; see decision 5 |
| `deployedAt`, `updatedAt` | Composer |
| `chainId` | Core `l1ChainId`, as a string |
| `token` | Seed `underlyingAddress` |
| `portal` | Core `portal` |
| `portalOwner` | Live read |
| `l2Token` | Core `token` |
| `rollupVersion` | Core `rollupVersion` |
| `certManager`, `nitroValidator` | Core `certManager`, `nitroValidator` (added) |
| `fpcFunder` | Core `fpcFunder` |
| `fpcBeneficiary`, `fpcBeneficiarySalt` | Core `claimFpc.beneficiary`, `claimFpc.salt` |
| `proverSubsidy` | Core `proverSubsidy` |
| `withdrawalSubsidy` | Core `withdrawalSubsidy`, or the zero address when disabled |
| `plainWithdrawalExecutor` | Core `plainWithdrawalExecutor` |
| `firstProverProofSubmitter` | Core `firstProverProofSubmitter` |
| `frozenNotesRefundVerifier`, `frozenDepositRefundVerifier`, `unprocessedDepositRefundVerifier` | Core fields of the same names (added) |
| `frozenNotesRefundVkSha256`, `frozenDepositRefundVkSha256`, `unprocessedDepositRefundVkSha256` | Core fields of the same names (added) |
| `pcr0` | Host release `measurements.PCR0`, through the fleet |
| `enclaveUrl` | Fleet `outputs.services.router_url` plus `/rpc`, as the relayer derives it in [deployment_receipts.ts](../yarn-project/oxide-relayer/src/config/deployment_receipts.ts) |

### `oxide-relayed` adds

| Field | Source |
| --- | --- |
| `operationExecutor` | Channel `executor.address` |
| `l2Broadcaster` | Channel `broadcaster.address` |
| `withdrawalProtocol` | The constant `l1-operation`. The relayer's manifest reader watches only entries that carry it |
| `relayerAddress` | Relayer `signerAddress` (added) |

### `oxide-full` adds

| Field | Source |
| --- | --- |
| `nameRegistry` | Provisioned `contracts.nameRegistryAddress` |
| `accountMetadataRegistry` | Provisioned `contracts.accountMetadataRegistryAddress` |
| `registrationController` | Provisioned `contracts.registrationControllerAddress` |
| `namePortal` | Provisioned `contracts.namePortalAddress` (added) |
| `sipaFactory` | Provisioned `contracts.sipaFactoryAddress` |
| `depositSIPAImplementation` | Provisioned `contracts.depositSIPAAddress` |
| `registrationSIPAImplementation` | Provisioned `contracts.registrationSIPAAddress` |
| `updateMetadataSIPAImplementation` | Provisioned `contracts.updateMetadataSIPAAddress` |
| `depositSubsidy` | Provisioned `contracts.depositSubsidyAddress` when enabled |
| `sipaResolver` | Provisioned `contracts.resolverAddress`, which `NameRegistry.resolver()` points to |
| `resolverProofVerifier` | Provisioned `contracts.resolverVerifierAddress` |
| `zkTranscriptLib` | Provisioned `contracts.resolverTranscriptAddress` (added) |
| `accountFactory` | Provisioned `accountFactoryPins.factory` |
| `entryPoint` | Provisioned `contracts.entryPointAddress` (added) |
| `paymaster` | Zero address; not deployed |
| `resolverGatewayUrl` | Provisioned `runtime.public_url` plus `/{sender}/{data}.json` |
| `resolverOperator` | Activated name stack's verified operator address |
| `ensDomain`, `ensNode` | Empty until ENS convergence |
| `accountServiceUrl` | Empty; the account service is deferred |

Entries have no `swapEscrowFactory` field until that contract is deployed.

## Receipt additions

The fields marked *added* are values that the unit workflows already hold
but didn't write into their receipts. Each one is a new receipt field plus
the line that writes it. Receipts carry no schema version. The parsers
require these fields, so receipts from earlier numbered test runs, which are
throwaway, do not parse.

| Receipt | New field | Written by | Value |
| --- | --- | --- | --- |
| Core | `certManager`, `nitroValidator` | `deploy_bridge.sh` | Etherplan output `contract:certManager` and `contract:nitroValidator`. The script already reads the Portal's address from the same output |
| Core | `frozenNotesRefundVerifier`, `frozenDepositRefundVerifier`, `unprocessedDepositRefundVerifier` | `deploy_bridge.sh` | Etherplan output `contract:frozenNotesVerifier`, `contract:frozenDepositVerifier` and `contract:unprocessedDepositVerifier` |
| Core | `frozenNotesRefundVkSha256`, `frozenDepositRefundVkSha256`, `unprocessedDepositRefundVkSha256` | `deploy_bridge.sh` | SHA-256 of `dist/refund_verifiers/keys/<circuit>/vk`. `build_refund_verifiers` writes this file earlier in the same run and checks the verifier it generates against the checked-in one |
| Core | `peripheryDeployment` | `deploy_bridge_contracts.sh` | The verified plan's creation proofs (block, transaction, code hash) for the executor, prover subsidy and withdrawal subsidy |
| Core | `retiredExecutors` | `publish_core_receipt` | See [Core revisions](#core-revisions). The envelope fields (`kind`, `id`, `environment`, `stage`, `anchorSha256`, `previous`, `requires`) come from the unit record library |
| Relayer (`verified`) | `signerAddress` | `relayer_publish_verified` | Derived from the `l1-private-key` secret. Activation already reads that secret to check it's seeded (`relayer_check_secrets … require-signer`) |
| Name stack (`provisioned`) | `contracts.namePortalAddress` | `name_stack_inputs runtime` | Name-registration output `contract:namePortal` |
| Name stack (`provisioned`) | `contracts.resolverTranscriptAddress` | `name_stack_inputs runtime` | Resolver output `contract:resolverTranscript`, the `ZKTranscriptLib` that the resolver verifier links |
| Name stack (`provisioned`) | `contracts.entryPointAddress` | `name_stack_inputs runtime` | `RegistrationController.ENTRY_POINT()`. This is a compile-time constant (`ERC4337Utils.ENTRYPOINT_V08`), not a deployment output |

Every addition except one copies a value that is already at hand where the
receipt is written. The exception is `signerAddress`, which is derived from
the key. `parseCoreReceipt` and the `select` guard in
`deploy_bridge_contracts.sh` require the new core fields.
`check_resolver_pre_relayer` checks `NAME_PORTAL()` and `ENTRY_POINT()`
against the new name-stack fields when the stack is provisioned.

## Core revisions

A bridge's core receipt has revisions, so its periphery contracts can be
replaced in place. The Portal and everything it was constructed with are
fixed for the life of the bridge: the FPC funder, CertManager,
NitroValidator, the three refund verifiers and their keys, the token (by its
class ID), the seed and the chain. `anchorSha256` hashes these fixed fields,
and every revision of a bridge has the same value. The executor, the prover
subsidy, the withdrawal subsidy and its price feed are the periphery. They
only point at the Portal, so a new revision may redeploy them; they are the
bridge's facts, the fields whose change publishes a revision. A different
value for a fixed field needs a new bridge ID.

`publish_core_receipt` publishes the bridge's first revision and moves
`deployments/bridge/<bridge ID>/current.json` to it. A rerun that verifies
the same facts publishes nothing and prints the current reference. A run
whose periphery differs publishes a new revision. That revision carries the
fixed fields and token evidence from the current one, takes the new
periphery, names the current one in `previous` and moves the pointer only if
nobody else moved it since it was read. When the executor changes, the old
executor and the withdrawal subsidy bound to it are added to
`retiredExecutors`, a record for operators. The relayer finalizes
withdrawals for the current executor only. Withdrawals burned on L2 name
their executor, so a relayer on the new revision drops any withdrawal burned
toward a retired one. Drain the old executor before replacing it
([runbook](core-deployment-shell-coordinator.md#revising-core-periphery)).

Once a bridge has a current revision, the core run checks its Etherplan plan
before apply (`check_core_plan`). Every fixed contract must be `reuse`, and
only the periphery may `deploy`. A run against a renounced Portal plans with
`portalOwnerRenounced`, so the owner check expects the zero address.

Units that use only the Portal depend on the bridge by identity (the bridge
ID and `anchorSha256`), and keep the revision they were built with in their
`requires.core.ref`: the host release, the fleet and the name stack. The
channel names no bridge, so a core revision leaves it alone. The relayer is
the one unit that uses the periphery, so it pins the core revision exactly.
A new revision redeploys it in place on the same relayer ID, and the
composer refuses the relayer until it is on the current revision, while the
fleets and the name stack carry on.

## Revisions

The published record wraps the flat entry:

```json
{
  "kind": "entry",
  "id": "dep-v8",
  "environment": "dev",
  "stage": "composed",
  "anchorSha256": "…",
  "previous": null,
  "requires": {
    "core": { "kind": "bridge", "id": "brg-v8", "pin": "exact", "ref": { "path": "…", "sha256": "…" }, "anchorSha256": "…" },
    "fleet": { "kind": "fleet", "id": "flt-v8", "pin": "exact", "ref": { "path": "…", "sha256": "…" }, "anchorSha256": "…" },
    "relayer": { "kind": "relayer", "id": "rly-v8", "pin": "exact", "ref": { "path": "…", "sha256": "…" }, "anchorSha256": "…" },
    "nameStack": { "kind": "nameStack", "id": "ns-v8", "pin": "exact", "ref": { "path": "…", "sha256": "…" }, "anchorSha256": "…" }
  },
  "entry": { "deploymentId": "dep-v8", "…": "…" }
}
```

The separate [manifest publisher](../.github/workflows/deployment-manifest-publish.yml)
adds a label to `entry` and publishes it under `manifest/<label>/<environment>/`,
so no catalog path can reach the public files. The record's anchor is the bridge's identity, so
a deployment ID stays on the bridge it was first composed with; `requires`
pins the exact revision of every part. A new revision of the entry is
composed when:
- a part publishes a new revision, such as a fleet update, a new relayer
  image or a core revision with new periphery, because the pinned revision
  in `requires` moves;
- the type is raised, from bridge to relayed to full;
- any public field or the warnings change.

A new Portal is a new bridge, and therefore needs a new deployment ID. Composing a revision
repeats every check, and `deployedAt` carries over from the first revision.
The composer reads the current entry before the live checks and refuses to
publish if another run moved it meanwhile. It publishes nothing when the
pinned revisions are unchanged and the entry would be identical to the
current one apart from `gitSha`, `deployedAt` and `updatedAt`.

## Running it

```sh
corepack yarn deploy compose_deployment plan|publish DEPLOYMENT_ID TYPE OUT_DIR BUCKET \
  CORE_REF FLEET_REF [RELAYER_REF [NAME_STACK_REF]]
```

Each `*_REF` is a file holding one `{path, sha256}` reference, and `TYPE`
decides how many there are. Both modes run every check and write
`request.json` and `entry.json` to `OUT_DIR`. `publish` also requires a clean
checkout, publishes the entry record, writes its reference to
`entry-ref.json`, and moves the entry's `current.json`. The command needs AWS credentials for the catalog and for the
fleet, relayer and resolver accounts, and `ETH_RPC_URL`, `AZTEC_NODE_URL` and
`AWS_REGION`. It also needs the built `tee-registrar` probe, which
`verify_tee_fleet.sh` runs.

The [Publish deployment manifest workflow](../.github/workflows/deployment-manifest-publish.yml)
is dispatched separately from Compose with an environment, deployment ID and
release label. The label defaults to `v1` and must be `vN` for a positive
integer N. The publisher reads the deployment's current private entry, adds
`label`, and selects a path from its type:

| Deployment type | S3 prefix in the releases bucket |
| --- | --- |
| `oxide-full` | `manifest/<label>/<environment>/` |
| `oxide-bridge` | `manifest/<label>/<environment>/bridges/` |
| `oxide-relayed` | `manifest/<label>/<environment>/relayed-bridges/` |

It updates two public files under that prefix:

- `releases.json` is an array with one entry
  per deployment ID. Publishing a new revision replaces that deployment's
  element and keeps the others, sorted by deployment ID.
- `current.json` is the labelled entry selected
  by this run.

CloudFront maps these to the same path without `manifest/` at
`https://<environment-domain>/`. The Compose workflow never writes public
files. An unchanged private entry can be selected by rerunning the publisher.
Each S3 replacement is conditional and atomic,
and `current.json` is written last as the selection marker. S3 does not
provide a transaction across the two keys; if the second write fails, a
rerun completes it. Bucket versioning retains earlier versions. These files
are separate from the older schema-v4 environment manifest read by the
relayer and L1 observer.

## Decisions

These are the choices made for the first version. Each one can change
without touching the unit workflows.

1. **Paths and namespacing.**
   - An entry is keyed by a deployment ID from the request, such as
     `dep-v8`. Several deployment IDs can name the same bridge.
   - Each revision is published at
     `deployments/entry/<deployment ID>/<sha256>.json`, and `current.json`
     points to the current one. The record's `requires` holds the receipt
     references the revision was composed from; there is no separate
     request record (decided 2026-10-01). The local `request.json` in
     `OUT_DIR` stays.
   - Entries are private to the catalog. No reader consumes them yet.
2. **Fields per type.** The deployment type decides which fields an entry
   has.
3. **A frozen Portal.** A first entry for a frozen Portal is an error. For a
   revision, `portal-frozen` is a warning.
4. **Lowering the type.** The composer refuses it.
5. **`gitSha`.** It is the composer's commit. It doesn't count as a change
   when the composer compares a revision with the current entry.

`relayer-signer-low-balance` fires below 0.05 ETH, or below
`DEPLOYMENT_MIN_RELAYER_BALANCE_WEI` when that is set.
