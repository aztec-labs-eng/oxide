# Investigate PCR0 approval and TEE fleet deployment (steps 4–5)

**Status: investigation checklist.** The [implementation plan](tee-deployment-implementation-plan.md) records the selected Portal path, dedicated VPC, proposed stack, work packages, and remaining production decisions. Start approval work with a real [EIF release manifest](enclave-release-build.md). This checklist does not authorize a contract transaction.

## What the code establishes

- [`OxidePortal`](../l1-contracts/src/core/OxidePortal.sol) lets its owner approve a `bytes32` PCR0 hash. Its approval mapping can hold multiple hashes, and this contract has no revoke function. [`TeeRegistry`](../l1-contracts/src/core/TeeRegistry.sol) is an alternative with an immutable PCR0 hash set at deployment. We need to identify which contract is actually deployed for this bridge.
- [`TEERegistrationLib`](../l1-contracts/src/core/lib/TEERegistrationLib.sol) computes that `bytes32` as `keccak256` of the PCR0 bytes in the attestation. Nitro CLI's PCR0 is 48 bytes, represented as 96 hex characters. The contract checks attestation freshness, public keys, and user data during registration. `OxidePortal` sets the maximum attestation age to one hour.
- `registerTee` records the per-boot signer and sends an L1-to-L2 registration message. The [L2 token contract](../noir-projects/oxide_token_contract/src/main.nr) has a function to consume that message. The enclave generates fresh keys when it boots in [`worker_data.ts`](../yarn-project/tee-enclave/src/worker_data.ts).
- [`start.sh`](../enclave/start.sh) starts the **inside-enclave** VSOCK listener. [`tee-proxy`](../yarn-project/tee-proxy/src/proxy.ts) expects a host-side bridge to it. The existing [`tee-router`](../yarn-project/tee-router/src/router.ts) routes requests by attested TEE identity and currently reads a Cloud Map-backed target registry; its code describes draining and ALB health behavior. These are software components, not evidence that the corresponding host service, registrar, Cloud Map service, or ALB is deployed here.

## Step 4 — approval investigation

- [ ] Identify the deployed bridge contracts and confirm whether approval belongs in `OxidePortal` or is fixed by `TeeRegistry`. Verify portal address, chain ID, L2 address, and rollup version against deployed state and the release manifest.
- [ ] Derive `pcr0Hash = keccak256(hex-decode(manifest.measurements.PCR0))`. Check the attestation parsing path during Step 5 host boot. Do not use the raw 48 byte PCR0 or NIST SHA3-256 as the `bytes32` argument.
- [ ] Design the approval review and owner transaction procedure: source and builder evidence, signer authority, transaction simulation, finality, on-chain readback, and record retention. Decide how to respond to a mistaken approval given the current portal's lack of revocation, and whether owner renounce is compatible with future upgrades.

**Output:** a reviewable approval procedure and the exact contract argument for a real release. Approval itself is a separate authorized action.

## Step 5 — deployment investigation

- [ ] Choose the parent host environment, region, instance capacity, IAM, network path, and deployment mechanism. Define how a host fetches the manifest's exact EIF object, verifies its SHA256 and PCR0/1/2, allocates Nitro resources, and starts the enclave.
- [ ] Decide whether to use the existing `tee-proxy` and Cloud Map-backed `tee-router` design. If so, specify the missing host VSOCK bridge, process supervision, service discovery writer, health checks, and load balancer configuration. If not, define how identity-pinned sealed requests reach the same enclave.
- [ ] Trace and test the per-boot registration sequence on L1 and L2, including attestation freshness, key rotation on restart, and when an instance becomes eligible for new traffic. Determine how old signer registrations are handled.
- [ ] Define a one-host validation followed by fleet rollout, drain, rollback, and failure handling. The current router's draining behavior is one candidate mechanism; decide how it interacts with in-flight identity-pinned requests and a bad PCR0 that cannot be revoked in the current portal.

**Output:** a concrete deployment design and a single-host experiment plan, with the chosen topology, startup and registration sequence, routing rules, health gates, capacity evidence, and rollback procedure. Then implement and test that design before fleet rollout.
