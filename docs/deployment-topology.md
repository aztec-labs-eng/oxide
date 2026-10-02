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
bridgeId: brg-v52 # required existing, finalized bridge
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
channel can be created for it or explicitly reused, according to the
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
created:
  channel: chn-v18
  bridge: brg-v52
  fleet: flt-v61
  relayer: rly-v43
  nameStack: ns-v29
  deployment: dep-v26
```

Every unit ID uses 1-4 lowercase letters followed by `-vN` and carries no environment
([unit workflow contracts](deployment-workflow-contracts.md#names-and-identity)).
The trust contracts belong to the bridge and the resolver to the name stack;
neither is a unit of its own.

The remote desired records contain the exact target identity, chosen economics
and metadata, selected build/profile revision, secret *references*, symbolic
component references and owner policy. Salts and state keys are not stored:
they derive from the environment and each unit's ID. A stage plan resolves
contract addresses and exact constructor inputs from built artifacts and
verified upstream receipts before any transaction. Each unit's receipts are
its revisions, linked by `previous` behind a `current.json` pointer; they
record actual artifact hashes, addresses, PCR0, code/state readbacks,
transactions, Terraform outputs and the dependencies the unit was built on.
A deployment entry pins the exact revision of each unit it composes; an
alias would point at an entry.

The first backing store can use versioned S3 objects for immutable desired
snapshots, plans and receipts, and DynamoDB for request idempotency and
locks; the catalog already keeps each unit's revisions and `current.json`
pointer in S3. Etherplan and Terraform retain separate backend
state per instance. The storage implementation can change without changing the
request API. Retrying `req-204` must reuse its IDs, from which the salts and
state keys follow; it must never allocate a second bridge because a job timed
out. Concurrent
requests use conditional writes and per-instance/signer locks.

## How an operation runs

1. **Submit and preview.** The operator chooses an operation, environment,
   target or existing bridge, and profile. The coordinator returns a request
   ID, resolved profile revision and generated graph. The planning stage builds
   artifacts, verifies upstream receipts and then shows predicted contract
   addresses, proposed state namespaces and required approvals. It rejects
   missing references or incompatible Portal/token/rollup inputs.
2. **Apply in dependency order.** The GitHub workflow receives the request
   ID. It plans and applies each independent unit
   against verified upstream receipts. The full-stack path deploys trust and
   operations; Portal and L2 Token; initializes their binding; builds and
   measures the EIF; presents PCR0 for owner review; approves it once and
   renounces; then admits a fleet, provisions names/resolver, starts the
   relayer, and activates the name resolver after the funded-deposit check.
   Each unit workflow refuses to change an anchored value under an existing
   ID and publishes a revision only when something changed. The alias moves
   only after readiness checks.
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
state backend, catalog and approvals. A **chain target** is the on-chain
network pair, not the environment: L1 chain ID/genesis plus Aztec Registry,
rollup version and resolved Rollup/Inbox/Outbox addresses. RPC URLs are
connectivity inputs, not chain identity.

A unit ID uses 1-4 lowercase letters followed by `-vN` and carries no environment. The environment
comes from the request, and tooling combines the two wherever uniqueness
needs both: catalog paths, Etherplan workspaces and mixers, Terraform state
keys, SSM overrides and AWS resource names. A bridge ID is permanently bound
to its Portal, token, underlying and chain, and to everything constructed
into the Portal. New Portal inputs or a new token mean a new bridge ID. PCR0
approval is on-chain and add-only; the approved host release is a fleet
choice, not part of the bridge's identity. Multiple fleets can serve one
bridge with its approved PCR0, sharing one host release; each fleet gets its
own registrar, router, identity store and Terraform states in the shared VPC.
Separate fleets on one Portal remain one on-chain signer trust domain.

Mutable changes such as fleet capacity, a relayer image or a bridge's
periphery contracts create a new revision of that unit in place. A change to
an anchored value allocates a new ID and deliberately moves consumers or
aliases after verification. Salts are public stable address inputs derived
from the environment and the unit ID, not credentials; owner and deployer
signing keys remain secret. A predicted CREATE2 address occupied without
verified creation proof is a conflict, never automatic adoption.

Profile revisions, source commits, contract bytecode, verifier/VK, EIF, image
and host bundle digests are separate version anchors. Receipts pin the exact
combination used. Human labels come later: they attach to IDs and must never
feed a state key, mixer or salt. How the composer records them in the
deployment entry is a separate design.

## Work needed in this tree

The current unit workflows, Etherplan specs, L2 deploy commands and
Terraform roots are building blocks, not this coordinator. Receipts,
revisions, derived salts, per-unit state keys and resource names, and the
dependency checks exist. Implement request admission/validation, remote
request records, idempotent ID allocation, profile resolution, staged
planning and resume. Generate instance-specific Etherplan inputs from those
records; split reusable trust from bridge deployment, handle zero-cut FPC
variants, and verify the final Portal state after owner renunciation. Add
mode-scoped relayer inputs. The core bridge
recipe now includes `ProverSubsidy` and can include `WithdrawalSubsidy` with a
verified feed. `DepositSubsidy` still needs its own deployment recipe.
