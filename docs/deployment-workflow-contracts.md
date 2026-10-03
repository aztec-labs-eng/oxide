# Unit deployment workflows: contract with the request coordinator

This document describes a future request-coordinator interface. It is not
the current operator interface. The implemented workflows take unit IDs and
catalog references directly: the name-stack workflow, for example, takes core
and channel receipt references and publishes a
[name-stack receipt](name-stack-deployment.md#output-json-for-consumers)
without a separate operator-authored spec.

The [Deploy Oxide CI workflow](deploy-oxide-ci.md) now coordinates those concrete-ID
unit workflows and passes their immutable receipt references. Request admission,
profile resolution and automatic ID allocation described below remain future work.

This is the design boundary for the five units: **bridge**, **channel**,
**fleet**, **relayer** and **name stack**. The future request coordinator
chooses which units to create or reuse, allocates their IDs, and invokes
these workflows. The unit workflows can also be run directly with concrete
inputs while the coordinator does not exist. They do not need to understand
a `full-stack` request or choose what other units to deploy.

## Names and identity

| Term | Meaning |
| --- | --- |
| Environment | Operational scope: AWS account/region, secrets, state backend, catalog root, signer and approval policy, and the one chain it deploys to. `dev` is an example. |
| Chain | The environment's on-chain network pair: L1 chain ID and genesis, Aztec Registry, rollup version and verified Rollup/Inbox/Outbox addresses. It is the `chain` block of the environment in `deployments/environments/<environment>.json`. RPC URLs are connectivity, not identity. A different rollup is a different chain, so moving to it changes the environment's chain. |
| Bridge seed | One bridge's own parameters: underlying token and code hash, subsidy owner, rate, global limit, FPC funding cut and withdrawal subsidy feed. It is checked in as `deployments/seeds/<environment>/<bridge ID>.json`. |
| Unit ID | The name of one bridge, channel, fleet, relayer, name stack or deployment entry: 1-4 lowercase letters followed by `-vN`, such as `sky-v2`, with a positive `N`, no leading zeroes, and at most 32 characters. The coordinator's default prefixes are `brg`, `chn`, `flt`, `rly`, `ns` and `dep`; custom prefixes are allowed for every kind. An ID carries no environment and must be distinct across kinds within an environment because tooling combines the environment and ID wherever uniqueness needs both. Everything that holds the unit's state hangs off the ID: its catalog directory, Etherplan workspace and mixer, Terraform state keys, SSM overrides and AWS names. |
| Revision | One published receipt of a unit. Revisions are content addressed under `deployments/<unit>/<ID>/`, each names the one before it in `previous`, and `current.json` names the latest. There are no version numbers: a unit's in-place updates are its revision history. |
| Anchor | The values fixed for the life of an ID, hashed into the receipt's `anchorSha256`. Every revision of a unit has the same anchor. A different value needs a new ID. |
| Dependency | A unit's recorded use of another unit, under `requires.<role>`. It is pinned `exact` (the upstream must be on the recorded revision) or `identity` (any revision with the same ID and anchor serves). |
| Receipt | Immutable evidence of what a unit workflow actually built, applied and verified. A dependent workflow consumes a receipt, not an address copied into a request. |

The environment pins the chain facts above. Each receipt records the chain it
was deployed against, and a workflow checks both the receipt and its RPCs
against the environment's chain before using an upstream receipt. Multiple
bridges and complete stacks share the environment's chain.

## One record shape

Every unit publishes the same envelope, filled in by one library,
[`unit_record.ts`](../tools/deploy/src/unit_record.ts):

```json
{
  "kind": "relayer",
  "id": "rly-v8",
  "environment": "dev",
  "stage": "verified",
  "anchorSha256": "…",
  "previous": { "path": "oxide-poc/dev/deployments/relayer/rly-v8/<sha256>.json", "sha256": "…" },
  "requires": {
    "core": { "kind": "bridge", "id": "brg-v8", "pin": "exact", "ref": { "path": "…", "sha256": "…" }, "anchorSha256": "…" },
    "fleet": { "kind": "fleet", "id": "flt-v8", "pin": "identity", "ref": { "path": "…", "sha256": "…" }, "anchorSha256": "…" },
    "channel": { "kind": "channel", "id": "chn-v8", "pin": "identity", "ref": { "path": "…", "sha256": "…" }, "anchorSha256": "…" }
  }
}
```

The rest of the record is the unit's own fields. `anchorSha256` hashes the
unit's own fixed values together with the identity (kind, ID and anchor) of
each upstream the unit is anchored by. A dependency's `ref` always records
the revision the unit was built with, whatever its pin.

| Unit | Stages | Own fixed values | Anchored by | Depends on | A rerun publishes when these change |
| --- | --- | --- | --- | --- | --- |
| Bridge | `core` | Seed, chain, Portal and everything built into it, token (by class ID) | nothing | nothing | The periphery: executor, subsidies and feed |
| Channel | `verified` | Executor address and code hash, Broadcaster address and class ID | nothing | nothing | Nothing: a rerun that reuses both contracts publishes nothing |
| Fleet | `ready` | none | core | core: identity | Host, services, AMI and Terraform outputs |
| Relayer | `deployed`, `verified` | none | core, channel | core: exact; fleet and channel: identity | Image, Terraform outputs and manifest URL |
| Name stack | `provisioned`, `activated` | Contract choices and resolver pin | core, channel | core and channel: identity; activation adds relayer: identity | Contracts, runtime, image, plans and watcher state |
| Deployment entry | `composed` | none | core | core, fleet, relayer and name stack: exact | The public entry fields |

Artifacts are not units: bridge seeds, host releases, registrar and router
image records, the L2 contract artifacts and saved plans. They are named by
their content, referenced as `{path, sha256}`, and have no `current.json`.
A host release does record its bridge as `requires.core`, by identity,
because the Portal, token and chain are built into the enclave.

Three rules follow from the shape:

- **Prepare checks the anchor before anything deploys.** A run that would
  change an anchored value under an existing ID is refused: "`<field>` is
  fixed for `<ID>`; a new value needs a new ID".
- **Publish is conditional.** A revision is published only when the stage,
  the dependencies or the unit's facts changed, and only if `current.json`
  still names the revision the prepare step saw. Timestamps, commits and
  evidence are not facts, so an unchanged rerun publishes nothing.
- **Every reader checks the dependency it was given.** A consumer compares
  the revision a request chose with what the unit recorded: the same
  revision for an exact pin, the same ID and anchor for an identity pin.
  Nothing reads the upstream's `current.json` for that; the composer
  separately requires every revision it composes to be current.

## Common workflow interface

Each unit workflow takes an environment, its own unit ID, and `{path,
sha256}` references to the upstream revisions it builds on. It resolves each
reference against the environment's catalog, hashes the bytes, parses the
record and checks the dependency rules above before planning. The
coordinator will eventually supply these from remote desired state; direct
unit runs supply them by hand. A small wrapper could expose `plan`, `apply`,
`verify`, and `resume`.

An internal invocation envelope could be as small as this (illustrative, not
an operator request):

```yaml
unit: fleet
id: flt-v8
environment: dev
requires:
  core: { path: "<bridge revision key>", sha256: "<digest>" }
```

The workflow loads and validates those objects, rather than trusting copied
Portal addresses in the invocation.

The unit workflow must not generate a replacement ID or salt on retry. Public
salts are derived from the environment and the ID
(`oxide:<purpose>:salt:v2:<environment>/<ID>`, reduced into the field): the
L2 token and ClaimFPC salts from the bridge ID, the Broadcaster salt from the
channel ID. Etherplan's CREATE2 salts derive from the unit's mixer,
`oxide/<environment>/<ID>`. A retry verifies existing resources and resumes
its transaction/apply journal before submitting anything again. It locks its
own state and any exclusive signer.

The result is a receipt in the shape above: source and artifact digests,
upstream dependencies, plans and transactions, verified on-chain state,
Terraform outputs and state keys, and readiness checks. Intermediate stages
capture irreversible steps; a `verified` or `activated` revision is
published only when that unit's promised result is true. The coordinator may
then pass the revision to another workflow. A unit never moves a product
alias or decides that a whole composition is live; the
[composer](deployment-composition.md) does that.

Plans are **staged**. An initial bridge plan can predict the Portal address;
a fleet release plan cannot be final until the Portal, Token and EIF have
verified receipts. Save and check the exact plan at each stage before apply.

## Bridge workflow

**Input:** the environment chain and a bridge seed; underlying token address/code/decimals; Portal
economics, caps and temporary owner; trust-set choice; optional FPC funding
choice; persistent subsidy owner and prover subsidy salt; optional withdrawal
subsidy choice, salt, and pinned ETH/USD feed; token metadata; signer secret
references and state keys. The contract and L2 token salts derive from the
bridge ID. A reused trust set is an explicit receipt reference. Otherwise the
bridge workflow creates the CertManager, NitroValidator and refund verifier
set that it needs.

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
withdrawal subsidy and feed pin, FPC choice, and all
creation/initialization proofs and Portal owner readback. An optional
renunciation record in the approval run artifact holds the owner transaction and
zero-owner readback; composed entries read `portalOwner` live. Subsidy
ownership remains with the separate `subsidyOwner`; rates and token balances need their own operational readbacks
before a relayer assumes a nonzero subsidy. This receipt can exist without a
fleet or public endpoint. A different Portal, Token, or constructor input gets
a new bridge ID. The executor and subsidies only point at the Portal, so a new
[core revision](deployment-composition.md#core-revisions) can replace them on
the same bridge ID. PCR0 approval is on-chain and add-only, so it is not part
of the bridge's receipt: the selected host PCR0 must be approved; the owner
can approve additional PCR0s while ownership remains, and cannot do so after
renunciation.

## Fleet workflow

**Input:** a bridge revision; a host release built for that bridge;
independent network and endpoint settings; router/registrar images;
registrar signer references; Nitro host sizing, pool revisions/capacity and
Terraform state keys. A fleet serves exactly one bridge: its anchor is the
bridge's identity, fixed by its first rollout. Many fleets can serve one
bridge, and they share one host release and its approved PCR0.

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
More hosts or a router image change revises that fleet rather than the bridge;
a rollout that changes nothing publishes nothing. The fleet depends on the
bridge by identity, so a core periphery revision leaves it alone.

## Relayer workflow

**Input:** a bridge revision, a ready fleet of that bridge, a channel,
immutable image digest, enabled modes, signer and RPC references, scan floor,
durable SQLite identity and infrastructure state keys. Name-stack state is
not an input unless a selected mode actually uses it.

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
readbacks. A durable verified relayer receipt records its dependencies after
submission and readiness checks pass: the core revision exactly, because the
relayer runs on its periphery addresses, and the fleet and channel by
identity.

**Final receipt:** Portal and fleet URL consumed, channel addresses, image
and modes, signer identity (never the key), state volume and cursor identity,
health/readiness observations and scan floor. An image or policy update keeps
the relayer ID and cursor if state compatibility checks pass. A core
periphery revision redeploys the relayer in place on the same ID, and the
composer refuses the old relayer until then. A different bridge or channel
needs a different relayer ID: the relayer's anchor is both identities,
because its L2 cursor follows one Broadcaster.

## Name-stack workflow

**Current input:** a core receipt reference (which names the bridge seed), a
channel receipt for the watcher, a stable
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
resolver-pointer transaction/readback, and depends on the relayer that served
the smoke test by identity. The automatic funded-sweep path needs
a compatible relayer; without one, report that external dependency and stop
at provisioned instead of claiming the whole product path is live.
The name stack's anchor is its bridge and channel identities, the profile's
contract choices and the resolver pins, so a core periphery revision, a
fleet update or a runtime rebuild keeps the name stack, while a changed
contract choice needs a new ID. An activated stack can be re-provisioned:
that publishes a `provisioned` revision, and a fresh smoke test publishes
`activated` again.
Creating a new name stack for an old bridge leaves the old name stack and its
records intact; migrating names and switching clients is a separate decision.

## Shared channel

The L1 `OperationExecutor` and L2 `Broadcaster` form the **channel**, a unit
in its own right: it has an ID (`chn-vN`), a `current.json` and an
anchor, which is the executor's address and code hash and the Broadcaster's
address and class ID. Both the relayer and the resolver watcher consume it.
The `ensure-channel` workflow either verifies a named existing pair or
creates a new one; the Broadcaster's salt derives from the environment and
channel ID, so one channel ID names one Broadcaster address per environment.
A rerun that reuses both contracts publishes nothing, and a different
contract under the same ID is refused. A full-stack request can allocate one
channel and pass it to the relayer and name stack, which depend on it by
identity. The channel records the chain, not a bridge, so later bridges on
the chain can reuse it. The
[channel deployment guide](l1-operations-deployment.md) covers both
contracts.

## What remains for the request coordinator

The later coordinator accepts an operator intent such as `full-stack`,
`bridge`, `fleet`, `relayer`, or `name-stack` with existing IDs where required.
It validates the graph, chooses `create`/`use`/`omit` for each dependency,
resolves versioned profiles, allocates stable IDs (salts and state keys
follow from them), and saves the expanded request before side effects. It
invokes the unit workflows in dependency order using verified receipts,
resumes by request ID, and publishes a composition/alias only after
cross-unit readiness checks. A request is submitted through an eventual
CLI/API; GitHub Actions can execute the request ID. The unit workflows should
not depend on which submission UI is chosen.

For `full-stack`, a new channel and bridge can run their
independent early stages, then the fleet uses the approved bridge, the
relayer uses bridge + fleet + channel, and the name stack uses bridge +
channel. A name stack cannot be requested without a bridge. A bridge-only
request finishes after Portal/Token/PCR0 approval; optional ownership
renunciation is a separate policy decision. It does not provision a fleet,
relayer or name stack. No request or receipt is maintained by hand in
Git. The bridge receipt includes its prover subsidy and any enabled withdrawal
subsidy. `DepositSubsidy` and the intentionally excluded auxiliary contracts
remain outside these standard unit contracts for now.
