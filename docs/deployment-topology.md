# Oxide deployment requests and remote desired state (proposal)

Operators should request an outcome, not edit an inventory of contract salts,
instance IDs and Terraform states. A coordinator expands the request, saves a
concrete desired graph remotely, then reconciles it against verified receipts.
Git holds versioned build recipes, profiles, workflow code and policy. It is not
the inventory of deployed instances.

The [unit workflow contracts](deployment-workflow-contracts.md) define the
bridge, fleet, relayer and name-stack seams that can be built independently
now. The request coordinator described here is the later workflow that
selects and connects them.

## Operator requests

These are examples of request payloads. The submission interface is still to
be designed; the intended seam is a CLI/API, with GitHub Actions executing a
saved request ID and revision. They are not YAML files to commit.
The selected target is a registered, versioned remote record. Bringing up a
new network first requires a `register-target` request that verifies its L1
chain and Aztec Registry/rollup identity; it does not require editing Git.

```yaml
operation: full-stack
environment: staging
target: aztec-sepolia-5
profile: usdc-standard
alias: usdc-canary
```

```yaml
operation: bridge
environment: staging
target: aztec-sepolia-5
profile: usdc-standard
```

```yaml
operation: name-stack
environment: staging
bridgeId: brg-01j... # required existing, finalized bridge
profile: names-standard
```

`full-stack` means create a bridge, its serving fleet, relayer, name stack and
resolver, plus their required trust and operations contracts. `bridge` means
create only the bridge and its required trust contracts. It is a **finalized
bridge**: Portal, L2 Token, measured enclave PCR0 approved once, then Portal
owner renounced. A bare Portal awaiting Token/PCR0/renunciation is an internal
workflow stage, not a completed deployable unit. It can have a final receipt
without a fleet or public endpoint; one can be attached later.

`name-stack` must have `bridgeId`. The coordinator derives the chain target,
Portal and underlying token from that bridge's verified receipt, then creates
the factory, deposit/registration contracts and Portal-specific blessings. Its
standard profile also creates a resolver and the required runtime. The
operations pair can be created for it or explicitly reused, according to the
selected profile/request. A name stack with no compatible bridge is rejected
before any state is allocated. It can be provisioned against a finalized
bridge without a fleet; activating its funded-deposit/resolver path also needs
a compatible relayer and end-to-end readiness checks.

Other request shapes can use the same model: `fleet` requires a finalized
bridge; `relayer` requires a bridge and a serving fleet; `stack-on-bridge`
creates those attachments around an existing bridge. Reuse is always named by
instance ID. Creating a full stack does not silently reuse another stack's
Portal, factory, fleet or state. A profile may define a default for reusable
trust or operations contracts, but the compiled request records the exact
decision before planning.

## What the coordinator stores

The request is small. Admission resolves the profile to an immutable source
revision, validates the target and inputs, allocates IDs and independent state
namespaces, generates each required public salt once, and saves the expanded
desired graph **before** any build, transaction or Terraform apply. For example,
the `full-stack` request might return:

```yaml
requestId: req-204
desiredRevision: 1
created:
  trust: trust-37
  operations: ops-18
  bridge: brg-52
  fleet: flt-61
  relayer: rly-43
  nameStack: name-29
  resolver: res-29
  composition: cmp-26
```

The remote desired records contain the exact target identity, chosen economics
and metadata, selected build/profile revision, generated salts, secret
*references*, symbolic component references, Terraform state keys and owner
policy. A stage plan resolves contract addresses and exact constructor inputs
from built artifacts and verified upstream receipts before any transaction.
Desired records are versioned independently per instance. A separate receipt
records actual artifact hashes, addresses, PCR0, code/state readbacks, transactions,
Terraform outputs and the desired revision that was applied. A composition
record names instances; an alias points to a verified composition receipt.

The first backing store can use versioned S3 objects for immutable desired
snapshots, plans and receipts, and DynamoDB for request idempotency, current
revision pointers and locks. Etherplan and Terraform retain separate backend
state per instance. The storage implementation can change without changing the
request API. Retrying `req-204` must reuse its IDs, salts and state keys; it
must never allocate a second bridge because a job timed out. Concurrent
requests use conditional writes and per-instance/signer locks.

## How an operation runs

1. **Submit and preview.** The operator chooses an operation, environment,
   target or existing bridge, and profile. The coordinator returns a request
   ID, resolved profile revision and generated graph. The planning stage builds
   artifacts, verifies upstream receipts and then shows predicted contract
   addresses, proposed state namespaces and required approvals. It rejects
   missing references or incompatible Portal/token/rollup inputs.
2. **Apply in dependency order.** The GitHub workflow receives the request ID
   and pinned desired revision. It plans and applies each independent unit
   against verified upstream receipts. The full-stack path deploys trust and
   operations; Portal and L2 Token; initializes their binding; builds and
   measures the EIF; presents PCR0 for owner review; approves it once and
   renounces; then admits a fleet, provisions names/resolver, starts the
   relayer, and activates the name resolver after the funded-deposit check.
   The alias moves only after readiness checks.
3. **Resume or inspect.** Every stage has a durable plan, journal and receipt.
   A failed run resumes the same request rather than recreating resources.
   `list`/`describe` query the remote desired state and receipts, so an
   operator can discover which bridge, fleet and name stack are live without
   reconstructing them from Git history.

The first preview cannot contain a final fleet Terraform plan: that plan needs
the deployed Portal/Token and measured EIF. The coordinator makes and saves
stage plans when those verified inputs become available. It also checks chain
state and approved inputs again before each apply.

## Identity and change rules

An **environment** is an operational policy scope: account, region, secrets,
state backend and approvals. A **chain target** is the on-chain network pair,
not the environment: L1 chain ID/genesis plus Aztec Registry, rollup version
and resolved Rollup/Inbox/Outbox addresses. RPC URLs are connectivity inputs,
not chain identity. A
bridge ID is permanently bound to its Portal, Token, underlying, target,
approved PCR0 and renounced owner. New Portal inputs, Token or PCR0 mean a new
bridge ID. Multiple fleets can serve one bridge only with its approved PCR0;
each fleet gets its own VPC, registrar, router, identity store, endpoint and
Terraform states. Separate fleets on one Portal remain one on-chain signer
trust domain.

Mutable changes such as fleet capacity or a relayer image create a new desired
revision of that instance and reconcile its existing state. Immutable changes
allocate a new instance and deliberately move consumers or aliases after
verification. Salts are public stable address inputs, not credentials; owner
and deployer signing keys remain secret. A predicted CREATE2 address occupied
without verified creation proof is a conflict, never automatic adoption.

Profile revisions, source commits, contract bytecode, verifier/VK, EIF, image
and host bundle digests are separate version anchors. Receipts pin the exact
combination used. A human stack label is an alias, not a substitute for those
anchors or for state identity.

## Work needed in this tree

The current Etherplan specs, L2 deploy commands, TEE release workflow and
Terraform roots are building blocks, not this coordinator. Implement request
admission/validation, remote desired records, idempotent ID/salt allocation,
profile resolution, staged planning, receipts and resume. Generate
instance-specific Etherplan inputs from those records; split reusable trust
from bridge deployment, handle zero-cut FPC variants, and verify the final
Portal state after owner renunciation. Parameterize Terraform backend keys and
resource names per fleet, relayer and resolver. Add the receipt-backed PCR0
approval/renunciation gate and mode-scoped relayer inputs. The core bridge
recipe now includes `ProverSubsidy` and can include `WithdrawalSubsidy` with a
verified feed. `DepositSubsidy` still needs its own deployment recipe.
