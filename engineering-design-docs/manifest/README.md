# Oxide deployment manifest

This directory is a worked example of the proposed manifest shape. The values are illustrative; the document boundaries and lifecycle are the proposal.

## Documents

```text
manifest/
  <environment-id>.json
  <environment-id>/<version-id>/latest.json
  releases/<mainnet|testnet>/<version-id>.json
  deployments/<environment-id>/<version-id>-<timestamp>.json
```

A **release** is the immutable identity of a set of protocol artifacts on `mainnet` or `testnet`. Its public version ID is exactly `vN`. Publishing an existing network/version with different artifact content is an error and requires a new version ID.

A **deployment** is an immutable record of one environment apply. It binds a release to the concrete chain, rollup, contracts, services, and endpoints produced or selected by that apply. Every successful full apply writes a deployment, even when it deploys an existing release again.

The **environment** index and each **latest alias** are mutable. For each version, `current` points to its latest deployment and `history` contains earlier deployments. `<environment>/<version>/latest.json` contains that same current deployment document for direct access. These pointers mean latest published; they do not mean live traffic.

The on-chain resolver record remains the authority for what is live. Resolver cutover is a separate operation from publishing a deployment.

## Release creation

The coordinator computes a canonical fingerprint over `artifacts`, including field names and values. `createdAt`, `gitSha`, `versionId`, `network`, and `schemaVersion` are metadata and are not part of that fingerprint.

On apply:

1. If no release has that fingerprint, the coordinator creates a release and its deployment.
2. If the fingerprint already belongs to the requested network/version, the coordinator reuses the release and creates only a deployment.
3. If the fingerprint belongs to another version on that network, the coordinator rejects the requested version rather than creating an alias.
4. If the requested network/version exists with another fingerprint, the coordinator stops and requires a new version ID.

Release lookup must use the fingerprint rather than `gitSha`: a commit can change deployment code or configuration without changing the protocol artifacts.

## Compatibility today

There is deliberately no `compatibility` block in the release document. Oxide does not currently expose authoritative `protocolApi`, `teeSigningProtocol`, or `relayerProtocol` constants, so publishing such values would imply guarantees that the code cannot validate.

Compatibility is instead established for a concrete deployment from exact identities:

- The release records hashes or class IDs for the L1 creation code, L2 artifact, refund verification keys, and TEE application.
- The deployment records the build digest and Git SHA from which its software was produced.
- `chainId`, `registry`, and `rollupVersion` pin the exact Aztec rollup instance used by the deployment. `registry` is the Aztec Registry reported by the node; it is not the Oxide AccountRegistry.
- Contract addresses, TEE measurements and URL, relayer address, and resolver configuration record the concrete participants.

The Oxide AccountRegistry and the other environment-owned account/resolver contracts live under `deployment.resolver`. They are copied into every deployment so each document is a complete snapshot even when those contracts persist across many deployments.

The coordinator must not assemble one deployment from unrelated build outputs. Resolver services, relayer, enclave, and deployment tooling must be traceable to the deployment's recorded build. This gives an exact, auditable deployment unit without claiming that independently built versions are interchangeable.

`schemaVersion` only versions these JSON document formats. It says nothing about protocol, resolver, relayer, TEE-signing, or rollup compatibility.

## Rollup compatibility

`rollupVersion` is deployment state, not release identity. The same release may be deployed again after a rollup reset, producing a new deployment with a different `registry` and/or `rollupVersion` without creating a new release, provided its protocol artifacts are unchanged.

Before publishing a deployment, starting a relayer, staging resolver services, or cutting over the resolver, the coordinator must read the Aztec node and verify:

- the node's L1 chain ID equals `chainId`;
- the node's registry address equals `registry`;
- the node's rollup version equals `rollupVersion`.

All rollup-bound resources in the deployment—Portal, L2 token, SIPA broadcaster, enclave configuration, resolver watcher, and relayer—must be created or checked against that same tuple. A mismatch is a failed apply or cutover, never a reason to silently rewrite the deployment.

A future Aztec _protocol compatibility version_ would be different from the deployment's `rollupVersion`. It should only be added to a release after Aztec exposes a stable value describing artifact/runtime compatibility and Oxide has a build-time and runtime check for it.

## Resolver compatibility and liveness

The deployment's `resolver` block describes the resolver configuration associated with that deployment. It does not select the live deployment. A resolver cutover should take a deployment ID and:

1. Load the immutable deployment and release.
2. Run the rollup checks above.
3. Stage the resolver watcher against that deployment's node, rollup, SIPA broadcaster, and resolver account.
4. Smoke-test the gateway.
5. Persist a pending cutover marker naming the version and immutable deployment ID.
6. Update the on-chain resolver record to the deployment's pool, L2 publishing address, and gateway URL.
7. Record the live **deployment ID** and version after the on-chain writes succeed, then clear the pending marker.

Recording a deployment ID rather than only a release label distinguishes two deployments of the same release. The manifest environment index remains unchanged by cutover; it records publication history, while the resolver record and operational live-deployment state record liveness.
The pending marker is retained across any record or live-pointer write failure. Teardown treats both
pending and completed pointers as liveness, closing the crash window in which on-chain traffic has
moved but the final operational pointers have not.

Today the resolver record shape and CCIP gateway behaviour are compatibility contracts embodied by their implementations. If they later evolve independently, the owning packages must first expose stable, testable identifiers—for example a resolver-record format and gateway API version. Only then should the release declare resolver compatibility, and cutover must compare the declaration with the running resolver before changing the live record.

## Relayer compatibility

The relayer should be started for a deployment ID, or for a version ID resolved through `environment.current`. It first validates the release network, then reads that exact deployment. At startup it must validate the manifest schema and the deployment's chain/registry/rollup tuple before processing work.

For now, the deployment build identity and the coordinator's same-build rule tie the relayer to the other components. The release is not claiming that arbitrary relayer builds are compatible with it.

If the relayer later has an independently versioned wire or operation protocol, its package must export an authoritative compatibility ID, embed it in the built image, and report it at startup or through a health endpoint. A release may then declare the accepted relayer compatibility ID or range. The coordinator must compare the built and running values with that declaration before publication and cutover.

## Introducing explicit compatibility later

An explicit compatibility dimension is ready to enter the release schema only when all of the following are true:

1. The component that owns the boundary defines the value and its bump rules.
2. The value is embedded in the corresponding build artifact rather than supplied only by deployment configuration.
3. The coordinator can read it from the built artifact and, where applicable, from the running component.
4. Tests prove both accepted and rejected combinations.
5. Changing the compatibility declaration changes the release fingerprint.

The likely independent boundaries are the resolver record/gateway API, relayer operation protocol, TEE signing format, and Aztec rollup protocol. They need not share one version number. The release can eventually carry a structured declaration for the boundaries that actually exist, but consumers should continue to use exact deployment pins for chain, registry, and rollup instance selection.

Until those conditions are met, a change that is known to make resolver, relayer, TEE, or rollup-facing behaviour incompatible must change one of the concrete release artifacts—or explicitly force a new release—rather than inventing an unchecked compatibility value.

## Change outcomes

| Change                                                                           | New deployment | New release                                                   |
| -------------------------------------------------------------------------------- | -------------- | ------------------------------------------------------------- |
| Reapply unchanged artifacts                                                      | Yes            | No                                                            |
| Address, endpoint, configuration, or infrastructure change                       | Yes            | No                                                            |
| Rollup reset with otherwise identical artifacts                                  | Yes            | No                                                            |
| L1 creation code, L2 artifact/class, VK, or TEE application changes              | Yes            | Yes                                                           |
| Incompatible resolver/relayer/protocol change not yet represented by an artifact | Yes            | Explicitly force one until a governed compatibility ID exists |

This keeps publication factual: releases say what was built, deployments say what was deployed, the environment says what was most recently published per release, and the resolver says what is live.
