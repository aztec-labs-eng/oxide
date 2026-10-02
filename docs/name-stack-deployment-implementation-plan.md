# Name stack deployment implementation plan

Status: revised after implementation review. The workflow consumes host and
channel receipts directly and publishes a name-stack output receipt. The
AWS plans, first fresh dev provision, external proof and funded-deposit
exercise, and activation remain to be run. The [deployment guide](name-stack-deployment.md)
gives the current operator interface.

Update 2026-09-30: the name stack now takes the core receipt instead of the
host release, and its anchors no longer include the host release or source
commit. The PCR0 check has moved to the deployment composer. Passages below
that describe a host-release input record the original plan.

Update 2026-10-01: the target record is gone. The chain identity is the
environment's `chain` in `deployments/environments/<environment>.json`, and the core receipt names a
bridge seed (`seed: {path, sha256}`) that holds only the bridge's parameters.
The channel receipt records the chain, not a bridge or target, so any
bridge on the chain can share it. Passages below about the target and a
target-scoped channel record the original plan.

Update 2026-10-01, unit identity: the name stack is a unit with the common
record shape ([unit workflow contracts](deployment-workflow-contracts.md#one-record-shape)).
Its ID is `ns-vN`, with no environment in it. Its dependencies are
`requires.core` and `requires.channel`, both identity pins, and activation
adds `requires.relayer`, also by identity. Its anchor is those two
identities plus the profile's contract choices and the resolver pins; a
changed anchor under an existing ID is refused before any apply. An
activated stack can be re-provisioned and re-activated. Passages below that
speak of "operations" mean the channel, and references held as top-level
`host`, `core` or `channel` fields are now entries of `requires`.

## Boundary and order

```text
remote target -> core receipt -> host release -> PCR0 approval on Portal
                     |              |                    |
                     +--------------+--------------------+--> name stack provision
channel receipt -----------------------------------> watcher runtime
verified fleet + channel -> relayer -----------------> name stack activation
```

Provisioning creates and verifies the name contracts, resolver infrastructure,
gateway, and watcher. It does not change `NameRegistry.resolver`. Activation is
a separate run after a compatible relayer passes a proof and funded-deposit
exercise. A verified fleet is needed for that relayer path, not for name
contract deployment.

For this first deployment flow, the name stack consumes the host release
reference after PCR0 approval. The host release references the core receipt,
which references the remote target. The name stack checks the selected PCR0
against the live Portal; another catalog receipt for approval would add no
required input. The name contracts only require an initialized, compatible
Portal; PCR0 approval is a workflow gate, not a contract dependency. Portal
ownership may remain with its owner. Record and recheck the owner address,
but do not require `owner() == address(0)`.
Ownership renunciation is a separate policy decision: it prevents later PCR0
approvals and removes the owner's immediate `freeze()` path while the rollup
remains canonical. The stronger "finalized bridge" definition in
[unit workflow contracts](deployment-workflow-contracts.md) needs updating to
distinguish approval from optional ownership renunciation.

## Immutable inputs and handoffs

All cross-workflow references use the catalog's `{path, sha256}` form. The
entrypoint resolves each reference against the private releases bucket and
checks the downloaded bytes. The GitHub dispatch names an environment, a
stable `namestack_id`, host and channel receipt references, and a stage.
The host supplies the core reference; core supplies the target reference.
Terraform defaults supply service settings. Site-specific DNS and network
values come from the selected GitHub environment; reviewed contract
parameters come from a checked-in Etherplan profile for the environment and
name-stack ID. Secret values remain in environment secrets or Terraform-created
Secrets Manager containers.

| Record | Producer | Required facts or references |
| --- | --- | --- |
| Target | Target publication before core | Chain ID/genesis, Aztec Registry and code hash, rollup/Inbox/Outbox, underlying token and code hash, bridge economics. Publish the exact bytes at an immutable key. |
| Core receipt | Core workflow | Existing Portal, L2 token, deployment and initialization evidence, plus `target: {path, sha256}`. Its existing `targetSha256` must equal `target.sha256`. |
| Channel receipt | `ensure-channel` workflow | Chain identity, channel ID, L1 OperationExecutor address/code/deployment proof, L2 Broadcaster address/artifact/salt and checkpointed deployment proof. The channel is a unit: its anchor is the executor and Broadcaster, and the Broadcaster salt derives from the environment and channel ID. |
| Name stack receipt | Name stack workflow after live verification | Core and channel dependencies (`requires`); deployed contracts, resolver image and proof pins, gateway URL, Terraform outputs, plans and readiness evidence. |

The core receipt's target reference replaces copied target fields in the
name-stack handoff. The current core target hash is computed from raw file
bytes, so the remote target's catalog SHA can be compared directly. Core receipt
consumers must read this reference; old core receipts remain immutable. The
first dev run uses new records rather than rewriting historical `004` objects.

Use the host release as the name stack's authoritative bridge input. Fetch its
core reference, then fetch the core's target reference. If an entrypoint also
accepts a core reference, require an exact match with the one in the host
release. The existing PCR0 approval workflow keeps its transaction and event
evidence as an inspection artifact; downstream workflows check the approval
mapping on chain at preflight. The verified fleet record already pins the
same host and core references for later relayer activation.

Publish stage receipts under `deployments/name-stack/<namestack_id>/`.
The workflow artifact exposes `name-stack-output.json` and its catalog
reference. `current.json` points to the last
verified provisioned or activated receipt and advances with a conditional
write. A failed stage leaves it unchanged. Keep immutable receipts distinct
from mutable selection.

Expose `plan`, `bootstrap`, `provision`, `verify`, and `activate` entrypoints
against the same upstream references and reviewed source revision. Plans are staged: the initial preview
can show contract addresses and state namespaces, while the runtime Terraform
plan follows the foundation outputs, contract verification, and image push.
Save and review the exact plan for each apply. A retry resumes the same
upstream selection, state, and transaction journal.

## Preflight and identity

Before any Terraform apply or L1 transaction, the name stack entrypoint must:

1. Fetch the host release, core receipt, target, and channel receipt
   by hash. Check environment, bridge ID, chain identity, and every reference
   link. Check the target byte hash against core
   `targetSha256`. Reject a target from a different bridge even if its fields
   happen to match.
2. Read the live L1 chain ID and genesis, Portal code hash, `UNDERLYING`,
   `REGISTRY`, `ROLLUP_VERSION`, `INBOX`, initialized flag, and L2 token
   binding. Compare them with the target/core/host records. Check the selected
   host PCR0 is approved and record the current owner; do not require zero.
   Verify the L2 token and Broadcaster against the intended Aztec network.
3. Check registration economics against the underlying token, Portal funding
   cut and amount caps. Check owner addresses, account-factory runtime pins,
   resolver circuit/VK/verifier pins, and that the channel belongs to
   this target. Reject a revised immutable constructor input under an existing
   `namestack_id`.
4. Pin the upstream references, source revision and creation-proof inputs for
   every stage and retry. Derive the existing
   `environment__namestack_id` Etherplan workspace and the two resolver
   Terraform state keys from that ID. Serialize applies for the same ID and
   exclusive L1 signer.

## Work packages

### 1. Complete the upstream references

- Publish and consume remote target bytes; add the target reference to new
  core receipts and verify its digest during core publication and consumption.
- Keep the existing PCR0 approval transaction and evidence flow. Add a live
  approval readback to the name stack preflight for the selected host PCR0;
  reject an unapproved host before any name-stack apply. Keep the fleet's
  existing core/host catalog inputs and readiness gates.
- Add an `ensure-channel` path. Use the existing L1 Etherplan project and
  L2 Broadcaster command, then publish one verified channel receipt. A name
  stack may reuse an explicitly named compatible channel.

### 2. Compile and plan the name contracts

- Replace the current multiline GitHub variables containing Portal, token,
  Registry, and channel addresses with generated temporary variable files
  from verified references. Use built artifacts and reviewed constructor inputs
  for the name contracts.
- Keep the three separate Etherplan projects and their order:
  `stealth-deposit`, `name-registration`, `resolver`. Keep their shared
  mixer (`oxide/<environment>/<name stack ID>`), separate remote states, and
  transaction journals.
- Build and pin artifacts, check the resolver circuit, and save each exact
  plan before applying it. Review CREATE2 addresses, account-factory creation
  proof pins, registry pointer calls, and the two one-time SIPA blessings.
  Retain plans durably for interrupted-apply recovery; a retry must reconcile
  the same upstream references, source artifacts and journal before
  submitting another transaction.
- Apply and verify each project before deriving inputs for the next from
  Etherplan output and live code hashes. Leave `NameRegistry.resolver`
  unchanged.

### 3. Provision the resolver service

- Build the `linux/amd64` image with the pinned native prover and run its
  proof smoke test on the target architecture. Record its ECR digest and
  circuit/verifier pins in an immutable image record.
- Apply resolver foundation in its name-stack state namespace. For a fresh
  database, use an explicit bootstrap stage: create the temporary SSM host,
  seed the application credential, run and verify the schema migration, then
  retire the host and ingress. Routine foundation applies require that
  completed state.
- Apply runtime using the verified contract addresses, channel receipt,
  and image digest. Seed the proxy DB URL and other secret versions outside
  Terraform state. Fund and verify the watcher's L2 account, review its token
  set and scan floor, and start the singleton watcher.
- Check contract links and both `(Portal, intent)` blessings, runtime image
  and state outputs, watcher volume/cursor/heartbeat, and public gateway
  health. Publish a **provisioned** receipt with these observations and the
  current registry resolver pointer. Gateway health alone does not claim a
  working CCIP or funded-deposit path.

### 4. Activate after the relayer is ready

- Consume a verified relayer deployment for the same bridge and channel
  identities; its fleet is the relayer's own dependency. The relayer workflow
  needs a durable verified receipt to make this a catalog handoff; until
  then, activation remains a separate explicit gate.
- Install a reviewed operator record for a test name and the public gateway
  URL/key. From an external client, complete CCIP lookup and on-chain proof
  verification. Fund a test SIPA and observe screening, watcher broadcast,
  L2 inclusion (a successful checkpointed broadcast, not proven), and relayer
  sweep with expected token balances/events.
- Only after that smoke test, submit the NameRegistry owner's
  `updateResolver` call, verify its transaction and getter, and publish an
  **activated** receipt referencing the provisioned and relayer receipts.
  Advance `current.json` only after these checks succeed.

## Verification and completion

The first implementation is complete when a fresh dev name stack can be
provisioned from immutable catalog references, with no bridge addresses copied
through GitHub environment variables. Test reference corruption and
cross-bridge mismatches before side effects; changed immutable anchors under
the same ID must fail. Verify all three repeat Etherplan
plans reuse their contracts and owner calls, both resolver Terraform roots
select the intended state keys, and a failed runtime check cannot advance
`current.json`.

Activation has its own completion gate: an external proof and funded-deposit
exercise passes through the selected relayer, the resolver pointer is read
back, and the activated receipt names the provisioned revision it activates
and depends on the relayer by identity. A provisioned stack remains a valid
intermediate result when a relayer is not yet ready.
