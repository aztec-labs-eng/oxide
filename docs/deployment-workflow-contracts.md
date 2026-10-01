# Unit deployment workflows: contract with the request coordinator

This document describes a future request-coordinator interface. It is not
the current operator interface. The implemented name-stack workflow takes
host and operations receipt references directly and publishes a verified
[name-stack receipt](name-stack-deployment.md#output-json-for-consumers); it
does not require a separate operator-authored spec.

This is the design boundary for the four workflows being developed now:
**bridge**, **fleet**, **relayer**, and **name stack**. The future request
coordinator chooses which units to create or reuse, allocates their IDs and
salts, persists remote desired state, and invokes these workflows. The unit
workflows can also be run directly with a concrete test spec while the
coordinator does not exist. They do not need to understand a `full-stack`
request or choose what other units to deploy.

## Names and identity

| Term | Meaning |
| --- | --- |
| Environment | Operational scope: AWS account/region, secrets, state backend, signer and approval policy, and the one chain it deploys to. `staging` is an example. |
| Chain | The environment's on-chain network pair: L1 chain ID and genesis, Aztec Registry, rollup version and verified Rollup/Inbox/Outbox addresses. It is the `chain` block of the environment in `infra/root/env.json`. RPC URLs are connectivity, not identity. A different rollup is a different chain, so moving to it changes the environment's chain. |
| Bridge seed | One bridge's own parameters: underlying token and code hash, subsidy owner, rate, global limit, FPC funding cut and withdrawal subsidy feed. It is checked in as `deployments/seeds/<bridge ID>.json`. |
| Unit ID | Stable identity of one bridge, fleet, relayer or name stack within an environment. Its state keys and receipts are derived from this ID, not a composition name. |
| Desired revision | Version of the concrete inputs for that unit. Changing a mutable input creates a new revision; changing an immutable anchor requires a new unit ID. |
| Receipt | Immutable evidence of what a unit workflow actually built, applied and verified. A dependent workflow consumes a receipt, not an address copied into a request. |

The environment pins the chain facts above. Each receipt records the chain it
was deployed against, and a workflow checks both the receipt and its RPCs
against the environment's chain before using an upstream receipt. Multiple
bridges and complete stacks share the environment's chain.

## Common workflow interface

Each unit workflow should accept a **concrete unit spec**, already assigned a
unit ID and desired revision, and references to verified upstream receipts.
The coordinator will eventually supply these from remote desired state; direct
unit runs can supply the same shape from a test fixture. A small wrapper could
expose `plan`, `apply`, `verify`, and `resume`. The transport can be an immutable
object URI plus SHA-256 rather than a large GitHub Actions input payload.

An internal invocation envelope could be as small as this (illustrative, not
an operator request):

```yaml
unit: fleet
phase: apply
spec: { uri: "<immutable fleet spec URI>", sha256: "<digest>" }
requires:
  bridge: { uri: "<final bridge receipt URI>", sha256: "<digest>" }
```

The workflow loads and validates those objects, rather than trusting copied
Portal addresses in the invocation. The same interface can use local fixture
URIs during direct development runs.

The common spec contains `environmentId` (which fixes the chain), `unitId`,
`desiredRevision`, a pinned build/profile revision, public salts allocated
once where needed, deployment parameters, secret **references**, and backend
state keys.
The unit workflow must not generate a replacement ID or salt on retry. It
verifies existing resources and resumes its transaction/apply journal before
submitting anything again. It locks its own state and any exclusive signer.

The result is a versioned receipt containing the spec hash, source and artifact
digests, upstream receipt IDs/hashes, plans and transactions, verified on-chain
state, Terraform outputs and state keys, and readiness checks. Intermediate
receipts capture irreversible stages; a final `verified` receipt is emitted
only when that unit's promised result is true. The coordinator may then pass
the receipt to another workflow. A unit never moves a product alias or decides
that a whole composition is live.

Plans are **staged**. An initial bridge plan can predict the Portal address;
a fleet release plan cannot be final until the Portal, Token and EIF have
verified receipts. Save and check the exact plan at each stage before apply.

## Bridge workflow

**Input:** the environment chain and a bridge seed; underlying token address/code/decimals; Portal
economics, caps and temporary owner; trust-set choice; optional FPC funding
choice; persistent subsidy owner and prover subsidy salt; optional withdrawal
subsidy choice, salt, and pinned ETH/USD feed; contract and L2 Token salts;
token metadata; enclave build selection; signer secret references and state
keys. A reused trust set is an explicit receipt reference. Otherwise the bridge
workflow creates the CertManager, NitroValidator and refund verifier set that
it needs.

**Work:** verify the chain and underlying; build/pin Solidity, Noir and refund
artifacts; plan/apply the L1 contracts; deploy and verify the universal L2
Token; call `Portal.initialize` once; build and measure the EIF against that
Portal/Token/chain tuple; review and approve the selected PCR0; read back
approval, Token binding and current owner. Ownership renunciation is an
optional step of the approval workflow, run once a fleet is ready on the
approved release. The core L1 plan also
deploys the Portal-bound prover subsidy and, when enabled, the withdrawal
subsidy bound to `PlainWithdrawalExecutor`. Positive FPC funding adds its funder
before the Portal. The existing core Etherplan example and L2 command cover
only part of this sequence; the [local deployment guide](deployment-pipeline.md)
and [PCR0 preflight](tee-release-approval.md) show the current seams.

**Verified receipt:** Portal and Token addresses, trust/verifier addresses,
underlying, seed and chain, plain withdrawal executor, prover subsidy, optional
withdrawal subsidy and feed pin, FPC choice, exact EIF lock and PCR0, all
creation/initialization/approval proofs and Portal owner readback. An optional
renunciation record in the approval run artifact holds the owner transaction and
zero-owner readback; composed entries read `portalOwner` live. Subsidy
ownership remains with the separate `subsidyOwner`; rates and token balances need their own operational readbacks
before a relayer assumes a nonzero subsidy. This receipt can exist without a
fleet or public endpoint. A different Portal, Token, or constructor input gets
a new bridge ID. The executor and subsidies only point at the Portal, so a new
[core revision](deployment-composition.md#core-revisions) can replace them on
the same bridge ID. The selected host PCR0 must be approved; the owner can approve
additional PCR0s while ownership remains, and cannot do so after renunciation.

## Fleet workflow

**Input:** an approved bridge receipt; independent network and endpoint
settings; router/registrar images; registrar signer references; host and proxy
bundle pins; Nitro host sizing, pool revisions/capacity and Terraform state
keys. A fleet serves exactly one bridge context.

**Work:** verify the Portal/Token/PCR0 and EIF lock; apply its own TEE platform,
services and releases Terraform states; populate secret values outside
Terraform state; bring up registrar/router; launch hosts from the approved EIF;
register each attested host on L1 and L2; admit it only after sealed readiness.
It does not build a new PCR0, approve one, or alter Portal ownership. The
[fleet coordinator notes](tee-fleet-coordinator-architecture.md) describe the
current admission boundary.

**Final receipt:** isolated state keys, VPC and service identity, endpoint,
pool/release pins, approved PCR0 match, and the requested ready host capacity
when that capacity is nonzero. A second fleet referencing the same bridge gets
independent VPC, registrar, router, identity state, credentials and endpoint.
More hosts or a router image change revises that fleet rather than the bridge.

## Relayer workflow

**Input:** an approved bridge receipt, a ready fleet receipt for that bridge,
an operations-pair receipt, immutable image digest, enabled modes, signer and
RPC references, scan floor, durable SQLite identity and infrastructure state
keys. Name-stack state is not an input unless a selected mode actually uses
it.

**Work:** verify Portal, Token, rollup, fleet URL and OperationExecutor/
Broadcaster pins; apply relayer foundation/runtime Terraform states; start
discovery with submission disabled; check cursor and durable storage; then
enable submission and verify the selected mode. The [relayer runtime guide](../yarn-project/oxide-relayer/README.md)
documents the current discovery and short-lived L2 payload constraint. Its
current v4 manifest parser still needs mode-scoped inputs before disabled
subsidy modes can omit subsidy addresses. Until then, publish the core prover
subsidy address and either the enabled withdrawal subsidy address or the zero
address in the manifest. Relayer preflight checks each nonzero subsidy against
its Portal or withdrawal executor and the Portal's underlying token. A
deployed subsidy starts with zero payout and no funding, so enabling a mode
that depends on a positive quote requires separate configuration and balance
readbacks. A durable verified relayer receipt pins the core, fleet and
operations catalog references after submission and readiness checks pass.

**Final receipt:** Portal and fleet URL consumed, operations addresses, image
and modes, signer identity (never the key), state volume and cursor identity,
health/readiness observations and scan floor. An image or policy update keeps
the relayer ID and cursor if state compatibility checks pass. A different
Portal needs a different relayer ID and state identity.

## Name-stack workflow

**Current input:** a core receipt reference (which names the bridge seed), an
operations-pair receipt for the watcher, a stable
name-stack ID, and an environment. A checked-in Etherplan profile supplies
reviewed constructor parameters for that environment and ID. The GitHub
environment supplies site-specific DNS/network values; Terraform supplies
service defaults. Resolver pins come from checked-in build inputs
and are recorded with the image. The fee token and rollup must be compatible
with the referenced Portal.

**Work:** deploy the SIPA factory and Portal-specific deposit implementation,
then the name registry, metadata registry, name portal, account factory,
controller and registration implementation; set registry pointers and bless
the Portal-specific implementations. Deploy the resolver verifier/Resolver,
then gateway and watcher. Keep the NameRegistry resolver pointer unchanged
until a separate activation stage has a compatible relayer and has validated
the funded-deposit/proof path. The [stealth](stealth-deposit-deployment.md),
[registration](name-registration-deployment.md), [resolver](resolver-deployment.md)
and [runtime design](resolver-infrastructure-design.md) documents describe
these current pieces.

**Provisioned receipt:** factory, registry, controller, SIPA and resolver
addresses; the `(Portal, intent)` blessing readbacks; circuit/VK and image
pins; gateway URL, watcher state and the current resolver-pointer readback.
The workflow can verify these resources without a fleet. An **activated
receipt** additionally includes the proof/funded-deposit smoke result and
resolver-pointer transaction/readback. The automatic funded-sweep path needs
a compatible relayer; without one, report that external dependency and stop
at provisioned instead of claiming the whole product path is live.
Creating a new name stack for an old bridge leaves the old name stack and its
records intact; migrating names and switching clients is a separate decision.

## Shared operations pair

The L1 `OperationExecutor` and L2 `Broadcaster` are consumed by both relayer
and resolver watcher. They need an independent environment-scoped ID, state and
receipt even if operators never see a separate top-level workflow. Provide a
reusable `ensure-operations` step or callable workflow that either verifies a
named existing pair or creates a new one with its own L1/L2 salts. A full-stack
request can allocate one pair and pass the same receipt to relayer and name
stack. The pair records the chain, not a bridge, so later bridges on the
chain can reuse it. The
[operations deployment guide](l1-operations-deployment.md) covers both
contracts. This is the cross-workflow dependency the four-unit design must
make explicit.

## What remains for the request coordinator

The later coordinator accepts an operator intent such as `full-stack`,
`bridge`, `fleet`, `relayer`, or `name-stack` with existing IDs where required.
It validates the graph, chooses `create`/`use`/`omit` for each dependency,
resolves versioned profiles, allocates stable IDs/salts/state keys, and saves
the remote desired revision before side effects. It invokes the unit
workflows in dependency order using verified receipts, resumes by request ID,
and publishes a composition/alias only after cross-unit readiness checks. A
request is submitted through an eventual CLI/API; GitHub Actions can execute
the request ID and pinned revision. The unit workflows should not depend on
which submission UI is chosen.

For `full-stack`, a new environment-scoped operations pair and bridge can run their
independent early stages, then the fleet uses the approved bridge, the
relayer uses bridge + fleet + operations, and the name stack uses bridge +
operations. A name stack cannot be requested without a bridge. A bridge-only
request finishes after Portal/Token/PCR0 approval; optional ownership
renunciation is a separate policy decision. It does not provision a fleet,
relayer or name stack. No request or receipt is maintained by hand in
Git. The bridge receipt includes its prover subsidy and any enabled withdrawal
subsidy. `DepositSubsidy` and the intentionally excluded auxiliary contracts
remain outside these standard unit contracts for now.
