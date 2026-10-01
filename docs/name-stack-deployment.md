# Name stack deployment and output receipt

The name stack consumes two catalog references: a core receipt and a verified
operations receipt. The core receipt names the bridge seed, and the chain comes
from the environment's `chain` in `infra/root/env.json`. Each reference is
`{path, sha256}` and every fetched object is checked against its digest. The
preflight checks the live Portal, L2 token, and operations contracts before an
apply. No operator-authored name-stack spec is published.

The name stack does not use the enclave, so it names no host release. Its
activation needs a verified relayer, and that relayer's fleet is ready only
with an approved PCR0. The deployment composer checks that approval against
the fleet's host release.

## Inputs

1. Run the core deployment for a fresh bridge seed and publish its core receipt.
2. Use an operations pair on the environment's chain, or run
   `ensure-operations.yml` to publish a new verified OperationExecutor and
   Broadcaster receipt. One pair can serve every bridge on the chain.
3. Dispatch `name-stack-deploy.yml` with `environment`, `namestack_id`,
   `core_path`, `core_sha256`, `operations_path`, `operations_sha256`, and a
   `stage`.

The checked-in [Etherplan profile](../etherplan/profiles/name-stack/README.md)
at `etherplan/profiles/name-stack/<environment>/<namestack_id>.ethpvars`
supplies the owners and registration economics. The contract builds provide
bytecode artifacts. During provision, `name_stack_inputs registration`
computes the AccountFactory and implementation runtime pins from the job's
build, the chain, and the `namestack_id` salt, and plan review checks them
against the saved plan before signing. The provisioned receipt records them
as `accountFactoryPins`. The SSM deployment inputs supply the signer keys, not the
constructor choices. The local profile mirrors the local rehearsal. The dev
profiles use the dev owner key and borrow the live staging v12 economics from
Sepolia. The owner key in the environment must match the profile's `owner`.

Resolver infrastructure uses Terraform defaults for service sizing and
limits. The SSM deployment inputs, per environment or per name stack, supply
site-specific values: VPC CIDR,
two availability zones, pinned PostgreSQL and Valkey engine versions, DNS
zone and names, alarm topic, sanctions-list URL, and the watcher's first scan
block. The deposit-token set comes from the
verified Portal underlying token. The environment and name-stack ID select
the two state keys. Contract addresses and the image digest come from
verified deployment outputs. Review all Terraform defaults in the plan before
an apply.

Foundation Terraform creates the resolver Secrets Manager containers and
exports their ARNs. `infra/resolver/env.json` names the required secret values;
the workflow seeds them from its environment secrets after foundation apply.
No secret value or source ARN belongs in a name-stack input JSON. The watcher
account derived from the L2 secret and salt must be deployed and funded with
Fee Juice before `provision` starts its watcher.

## Stages

1. `plan` builds artifacts and saves the first stealth-deposit and foundation
   plans. Review the CREATE2 addresses, factory creation-proof pins, cost,
   state namespace, and bootstrap resources.
2. `bootstrap` creates the temporary SSM database host, seeds the application
   credential, runs and verifies the schema migration, and retires the host.
   It publishes a bootstrap receipt.
3. `provision` builds and smoke-tests the amd64 resolver image, deploys and
   verifies the three Etherplan projects, applies foundation and runtime,
   starts the watcher, and publishes a provisioned receipt. It leaves
   `NameRegistry.resolver` unchanged.
4. `verify` rechecks the current receipt and live Portal, contracts, gateway,
   and watcher without moving the current pointer.
5. `activate` requires a compatible verified relayer receipt and reviewed
   external CCIP and funded-deposit evidence. It then updates the registry
   resolver pointer and publishes an activated receipt.

A name stack's identity is `anchorsSha256`: the SHA-256 of its bridge (the
bridge ID and the core receipt's `anchorSha256`), its operations reference,
contract choices and resolver pins. A later `plan` or `provision` under the
same `namestack_id` must produce the same anchors. The host release, the
source commit and the core revision are not anchors, so a fleet update, a
runtime rebuild from a newer commit or a
[core periphery revision](deployment-composition.md#core-revisions) keeps the
name stack. A rebuild must still
reuse every contract. When a current receipt exists, each Etherplan plan must
be reuse-only before its apply, and the published contract addresses must
equal the previous receipt's. A contract change needs a new `namestack_id`.

Saved Etherplan and Terraform plans are published to immutable catalog keys
before apply. The three Etherplan projects share the
`environment__namestack_id` workspace and keep separate state and journals.
Resolver foundation and runtime use
`resolver/<environment>/<namestack_id>/<root>/terraform.tfstate`.

## Output JSON for consumers

The provision stage publishes the immutable JSON receipt at
`oxide-poc/<environment>/deployments/name-stack/<namestack_id>/<sha256>.json`.
It writes the exact receipt to the workflow artifact as
`name-stack-output.json` and its `{path, sha256}` as `provisioned-ref.json`.
The S3 `current.json` object contains the reference to the last verified
provisioned or activated receipt. Downstream consumers fetch and hash the
receipt using that reference, then read the fields they need. The receipt
includes:

```json
{
  "stage": "provisioned",
  "environment": "dev",
  "namestackId": "ns-dev-005",
  "anchorsSha256": "<sha256 of bridge, operations, contract choices and resolver pins>",
  "bridge": { "bridgeId": "<bridge ID>", "anchorSha256": "<core anchorSha256>" },
  "core": { "path": "<core revision key>", "sha256": "<sha256>" },
  "operations": { "path": "<operations receipt key>", "sha256": "<sha256>" },
  "contractProfileSha256": "<sha256 of checked-in Etherplan profile>",
  "accountFactoryPins": {
    "factory": "<address>",
    "implementation": "<address>",
    "accountFactoryCodeHash": "<bytes32>",
    "accountImplementationCodeHash": "<bytes32>"
  },
  "contracts": {
    "portalAddress": "<address>",
    "nameRegistryAddress": "<address>",
    "resolverAddress": "<address>",
    "sipaFactoryAddress": "<address>"
  },
  "runtime": { "public_url": "<gateway URL>" },
  "image": { "path": "<image record key>", "sha256": "<sha256>" },
  "resolverPin": {
    "circuitSha256": "<sha256>",
    "vkSha256": "<sha256>",
    "verifierSha256": "<sha256>"
  }
}
```

The actual receipt also carries verified Terraform outputs, state keys,
plan references, bootstrap evidence, watcher funding observation, secret
version IDs, and live verification results. It contains no secret values.
Receipts carry no schema version; readers require the current fields.
The activated receipt references the exact provisioned and relayer receipts
and records the resolver update transaction. Both stages advance
`current.json` only after verification passes.

## Activation evidence

The activation dispatch takes the verified relayer `path` and `sha256`, and
optionally a JSON `smoke_evidence` value. Without one, the job runs
`name_stack_smoke`, which produces the evidence against the provisioned stack:
it registers a resolver operator and a test name, resolves the name through the
public gateway, funds the resolved SIPA, then waits for the watcher's L2
broadcast and the relayer's L1 sweep. It finds the broadcast from the
Broadcaster's `L1Operation` events while the node still holds the tx, so the
evidence needs no log lookups. The owner key, decrypted in the step from the name
stack owner keystore, funds the smoke, and each step is recorded in `smoke/smoke-state.json` so an
interrupted smoke resumes. `relayer-activate.yml` writes the relayer reference as
`verified-ref.json` in its artifact; the relayer's `current.json` names the
same receipt. The relayer must serve the same bridge and operations receipt
as the provisioned name stack, and its fleet must serve the same bridge. The evidence must contain the exact
`provisioned` and `relayer` references, `operator` with `address` and
`txHash`, `ccip` with the public gateway `url`, `extraData`, and
`expectedResult`, and `fundedDeposit` with `sipa`, `token`, positive `amount`,
`sipaSweepTxHash`, `l2TxHash`, `relayerTxHash`, and at least two historical
`balances` entries. Each balance entry has `address`, `beforeBlock`,
`before`, `afterBlock`, and `after`. Include the funded SIPA and Portal;
the SIPA must empty and the Portal balance must rise. The `l2TxHash` broadcast
must be checkpointed (or later) on L2 and must have executed successfully; the
smoke test does not wait for it to be proven. For a retry after the owner
transaction, include `resolverTxHash`.
