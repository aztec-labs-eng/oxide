# Manifest v5 implementation plan

This is the implementation contract for the JSON shape in this directory. It replaces schema v4 paths rather than mutating their immutable objects.

## Invariants

1. A full `oxide env apply --env <env> --version <version>` always produces one immutable deployment document after all of its required state exists.
2. A release document is created only when the canonical `artifacts` fingerprint is new. Reapplying the same artifacts reuses the existing release.
3. A network/version release identity is immutable. Reusing it with another fingerprint fails and requires a version bump. Creating a second version for an existing fingerprint on the same network also fails rather than creating an alias.
4. Deployment and release objects are create-only. Retries may confirm an identical object but may never overwrite it with different content.
5. `<env>.json` uses an S3 ETag compare-and-swap loop so concurrent publishes for different versions merge rather than lose data.
6. `<env>/<version>/latest.json` mirrors the current immutable deployment. Conditional writes and index rechecks prevent older concurrent publishers from winning last.
7. `environment.current[versionId]` means the most recently published deployment for that version. It is not a live channel.
8. Resolver cutover remains the live-traffic operation. It records durable intent before the first on-chain write, records the exact live deployment ID after all writes succeed, and only then clears the intent; teardown treats either marker as liveness.
9. Teardown never deletes a release, deployment, or latest alias. If the torn-down version has a `current` deployment, teardown moves that ID into `history` and removes only the `current` entry. An already-retired version is a no-op.

## Publication paths

```text
<environment>.json
<environment>/<version>/latest.json
releases/<mainnet|testnet>/<version>.json
deployments/<environment>/<version>-<timestamp>.json
```

Release and deployment responses use immutable one-year cache headers. The environment index and latest aliases use `no-cache` and are invalidated after successful updates.

## Artifact identity

The release fingerprint is SHA-256 over a canonical JSON encoding of `artifacts`. The coordinator obtains the fields from the recorded build, not from the checkout's current Git head:

- L1 creation bytecode is read from Forge build artifacts and hashed per deployed contract implementation.
- The OxideToken compiled artifact is hashed and its Aztec contract class ID is derived from that same artifact.
- Refund verification keys are hashed directly.
- The TEE application hash covers the source-only application bundle; the deployment-specific EIF remains in `deployment.tee.eifSha256` because Portal, L2 token, chain, and rollup values are stamped into it.

`gitSha` and `buildDigest` are provenance. They do not decide whether the protocol artifacts constitute a new release.

## Coordinator graph

Partial manifest publishers are removed from `resolver contracts`, `resolver apply`, and `protocol deploy`. One environment-owned graph node publishes the complete snapshot:

```text
protocol:smoke ───────┐
resolver:apply ───────┼─> env:publish-deployment ─> relayer:apply ─> resolver:cutover
relayer:seed ─────────┘
env:uniswap-pool ────────────────────────────────> env:fund-fpc ────┘
```

`env:publish-deployment` gathers protocol-version state, resolver state, build provenance, the relayer signer, and the fleet measurement. It refuses an incomplete tuple rather than writing zero-filled or partial documents.

The write order is:

1. Validate the assembled release and deployment locally.
2. Create or verify the immutable release.
3. Create or verify the immutable deployment.
4. Compare-and-swap `<environment>.json`, moving the prior current deployment into history.
5. Synchronize `<environment>/<version>/latest.json` with the authoritative current deployment.
6. Invalidate and verify the public environment index and latest alias.
7. Record the successfully published deployment ID in version-scoped operational state.

A version-scoped pending deployment ID makes a retry after a partial three-object write reuse the same immutable deployment key. It is cleared only after the environment index and operational marker are complete.

The environment coordinator is the single manifest writer. It lists existing immutable releases before creating a new label, which rejects sequential aliases. Because this design deliberately has no catalog or fingerprint lock object, two independent coordinators racing different release labels cannot obtain an atomic cross-key uniqueness guarantee from S3 alone; deployment automation must serialize manifest publication per environment.

## Consumers

Consumers receive the URL of `<environment>.json` plus a version selection. They resolve:

```text
environment.current[versionId]
  -> releases/<mainnet|testnet>/<versionId>.json
  -> deployments/<environment>/<deployment-id>.json
```

The relayer validates schema v5 and rejects a release from the wrong network before loading its deployment. It uses the deployment's concrete Portal, L2 token, rollup version, enclave URL, resolver AccountRegistry/SIPA broadcaster, subsidy managers, executor, and FPC funder. It also checks the deployment's chain, Aztec Registry, and rollup version against the connected node before processing work.

The registration UI uses an explicitly configured version ID when several versions are current. It may infer the version only when `environment.current` contains exactly one entry.

## Rollout

Infrastructure publishes the schema-v5 root environment URL in SSM and grants the deploy role access to every v5 path. Schema-v4 release and deployment objects remain untouched wherever their buckets still exist. The v5 publisher writes no redirects and never overwrites an old immutable key. Clients move to the new root URL and require schema v5. The torn-down staging bucket needs no live data migration; its next successful apply seeds the v5 index and aliases.

Focused unit tests cover canonical fingerprints, current/history transitions, URL resolution, relayer field mapping, teardown retirement, and graph ownership. Type checks, fixture schema validation, Terraform formatting, and affected package tests gate completion. The S3 write path itself relies on conditional requests (`If-None-Match` for immutable documents and `If-Match` for the environment index); an integration test against S3 remains follow-up coverage rather than a prerequisite for this local implementation.
