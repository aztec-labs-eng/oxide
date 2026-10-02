# TEE approval and independent fleet: implementation plan

> Historical plan: its dedicated-VPC design is superseded by the greenfield [shared network](../infra/root/NETWORK.md).

**Status:** Working implementation plan for steps 4–5 and the fleet coordinator in package 6. No production PCR0 has been approved and no fleet has been deployed by this plan.

## Scope and confirmed choices

The [release build](enclave-release-build.md) produces an EIF and `release.json`. This plan starts with that exact artifact. The first real TEE release will register through **OxidePortal** and run in a **dedicated eu-west-2 VPC**. The stack will use its own Terraform state and resources rather than import the old upstream deployment environment. Upstream code is useful as a reference for transaction order and failure cases; it is not the infrastructure specification.

The deployed Portal address, L1 chain ID, L2 token address, rollup version, owner, and chain endpoints still need on-chain verification. The current build workflow has not published a real release: its runner, artifact bucket, and real bridge inputs remain prerequisites.

The client protocol sets the fleet boundary. A plaintext `getAttestation` request can select a ready enclave. Subsequent HPKE-sealed requests carry `x-oxide-tee` and must reach that exact live identity. A router must never silently send a sealed request to another enclave. The [client transport](../yarn-project/oxide-client/src/enclave_transport.ts), [enclave RPC](../yarn-project/tee-enclave/src/rpc.ts), and [Portal registration library](../l1-contracts/src/core/lib/TEERegistrationLib.sol) establish these requirements.

## Topology

```text
client --HTTPS--> ALB --> identity router --> parent-host proxy --> TCP/VSOCK bridge --> enclave
                                  ^                   |
                                  |                   +-- private attestation/readiness probe
                           identity registry <--- registrar ---> OxidePortal (L1) ---> L2 token
```

Use one enclave per EC2 parent host initially. Run hosts in private subnets without public IPs. Keep the router and registrar in private subnets; the ALB is the public entry point. Give the parent only artifact-read and operational permissions. Keep the funded L1 and L2 registration identities in the registrar's separate trust boundary. The parent cannot admit itself to the identity registry.

## Decisions and options evaluated

| Area | Options considered | Working decision and reason |
| --- | --- | --- |
| L1 registration | `OxidePortal` or `TeeRegistry` | **OxidePortal, confirmed.** The current client reads Portal bindings. The L2 token consumes registration messages from its stored Portal address, so `TeeRegistry` would require contract and client changes. |
| Network | Existing VPC or dedicated VPC | **Dedicated VPC, confirmed.** It gives this stack its own address range, routes, and network change lifecycle. The registrar still needs a defined path to L1/L2 RPC endpoints. |
| Parent orchestration | EC2 Auto Scaling or EKS | **EC2 Auto Scaling, proposed.** One enclave per host makes Nitro CPU/memory allocation and boot identity explicit. Start with one host; size and scale from a load test. |
| Client endpoint | Direct host address or identity-aware router | **Router for the fleet, proposed.** A direct private host endpoint is useful for the first experiment. The public fleet endpoint must route `x-oxide-tee` to one identity. |
| Identity registry | Existing Cloud Map view or a lease-based registry | **DynamoDB leases, chosen in package 5.** Each TEE identity has explicit readiness, expiry, and drain state. The router rejects expired records and stale snapshots; DynamoDB TTL is cleanup only. See [registry design](tee-identity-registry.md). |
| Registrar runtime | On-host process, upstream Lambda pattern, or separate worker | **Standalone worker, confirmed; no Lambda.** Package 4 runs once per host with a local job journal. Package 6 must make it a supervised, durable, off-host fleet service and deploy its key custody. |
| Proxy/router code | Reuse unchanged or replace | **Keep the wire protocol and proven forwarding logic.** Package and supervise the proxy, add real readiness, and refactor the router's registry and health decisions. Rebuild only where behavior must change. |

These proposed choices are implementation defaults for the first host experiment. Record measurements and revise them before public fleet rollout.

## Step 4: release review and PCR0 approval

The [automated PCR0 approval preflight](tee-release-approval.md) runs from the release workflow. A separate manual workflow uses the same checks to submit and verify the owner transaction before host deployment.

1. Confirm the deployed Portal and token topology, owner authority, bridge tuple, and code/version against both chains. Compare the tuple with `release.json` and the image build inputs.
2. Review source commit, Docker context, native double-build result, builder pins, EIF file SHA256, S3 checksum, and `describe-eif` PCR0/1/2. Pin the manifest object version or checksum in a release descriptor so deployment cannot silently read changed manifest bytes.
3. Compute `pcr0Hash = keccak256(hex-decode(manifest.measurements.PCR0))`. PCR0 is 48 bytes; the contract argument is the 32-byte Keccak hash. Cross-check the parsed attestation PCR0 during Step 5 host boot.
4. Prepare and simulate `OxidePortal.approveTeePcr0(pcr0Hash)`, obtain the authorized owner signature, wait for finality, read back `$approvedTeePcr0(pcr0Hash)`, and archive the transaction with the reviewed manifest. The owner transaction is separate from Terraform and from per-host registration.

**Production gate:** `OxidePortal` currently has no PCR0 revocation, and L1/L2 signer registration is add-only. Removing a host from routing does not erase on-chain authority. Decide the contract-level emergency and signer-retirement procedure before a production approval; do not equate network removal with revocation.

## Step 5: host boot and admission

The host and registrar implement this state sequence. Terraform creates durable infrastructure; it does not store per-boot identities or submit contract transactions.

1. **Prepare host.** Boot a pinned enclave-capable AMI. Configure the Nitro allocator, logging, host proxy, and process supervisor. Download `release.json` by its exact S3 key and verify its pinned checksum/version. Download the EIF by `eifObjectKey`, verify `eifSha256`, and compare `describe-eif` PCR0/1/2 and bridge context with the reviewed manifest. Any mismatch stops boot.
2. **Start enclave path.** Run `nitro-cli run-enclave` with measured CPU/memory settings and no debug mode. Record the enclave CID. Start and supervise the parent-side TCP-to-VSOCK bridge and proxy. The EIF's [start.sh](../enclave/start.sh) only creates the inside-enclave VSOCK-to-TCP bridge. Stop admission immediately if the enclave or bridge restarts.
3. **Attest and register.** The standalone registrar reaches the host over a private address and obtains its boot attestation. It verifies the Nitro certificate chain against the pinned AWS root, user-data binding, PCR0/1/2, release identity, and Portal approval before staging. It calls `registerTee` on L1, waits for finality, consumes the emitted L1-to-L2 message, and reads signer approval at a checkpointed L2 state. Portal accepts the document only within one hour, so the first host must finish registration within the worker's safety margin or be restarted with a new identity. Fresh attestation for the same keys is a deferred experiment in `.context/todos.md`.
4. **Prove readiness.** Send a newly HPKE-sealed `getAttestation` through the proxy and VSOCK path. Only the enclave with the attested encryption private key can decrypt it and return a sealed response. Compare all returned keys with the registered identity. A dedicated challenge RPC is a deferred experiment in `.context/todos.md`. `/health` on the existing proxy is process liveness only and cannot admit a host.
5. **Admit identity.** The package 6 coordinator must confirm the host is still the current ASG instance, complete its launch hook, confirm it is `InService`, and repeat the sealed probe before writing a `READY` lease. The record contains identity, instance and boot generation, release ID, private IP/port, and a short expiry. Renew only after a fresh sealed probe and a matching generation. New attestation requests select only `READY` records. A pinned request may use its exact `READY` identity or an intentionally `DRAINING` identity until the drain deadline. It must reject unhealthy, expired, or replaced identities.

On an enclave restart, remove or expire the old routing record before admitting the new key pair. An unexpected failure needs bounded detection through active probes or leases. Old L1 bindings and L2 approvals currently remain on-chain; record them for audit and address retirement separately.

## Terraform layout

Use a new root under `infra/tee/` with an isolated backend. Split platform resources from release-specific host pools so a new EIF can run beside an old one during rollout. A suggested layout is:

```text
infra/tee/platform/             dedicated VPC, routes/endpoints, ALB, router and registrar runtime,
                                identity registry, IAM, logs, alarms, and artifact access
infra/tee/releases/             active per-release pools and reviewed release descriptors
infra/tee/modules/tee_host_pool/ launch template, enclave options, instance profile, ASG,
                                lifecycle hooks, host bootstrap inputs, and alarms
```

Start with the `tee_host_pool` module because it is instantiated for each release. Extract other modules only when a boundary is reused or makes ownership clearer. The platform must define controlled egress for the registrar's L1/L2 RPC calls and access to S3, container images, logs, and management services. Do not give parent hosts registrar keys or registry-write permissions.

The release descriptor should pin at least the manifest S3 bucket/key and checksum or object version, EIF SHA256 and PCR0/1/2, source commit, Portal/chain tuple, AMI ID, proxy artifact digest, and host bootstrap version. A Terraform plan can show which pool changes. Runtime verification repeats those checks on every new host.

## Application work and repository state

| Work item | Starting point | Required result |
| --- | --- | --- |
| Buildable packages | `tee-proxy`, `tee-router`, `telemetry`, `oxide-client`, and `l1-contracts` source exists here, but their package manifests are absent. The proxy/router Dockerfiles still reference upstream workspaces such as `deploy-lib` and `tee-registrar`. | Restore only the workspaces needed by the new build graph or simplify the Dockerfiles and lockfile. Pin and publish separate proxy/router/registrar artifacts. |
| Host controller | New host bootstrap scripts and `systemd` units; [proxy.ts](../yarn-project/tee-proxy/src/proxy.ts) and `enclave/start.sh` provide the two existing endpoints. | Exact artifact checks, Nitro launch, CID-aware bridge, supervision, safe restart, and a private host probe. |
| Enclave readiness | Existing boot attestation and sealed `getAttestation` in [worker_data.ts](../yarn-project/tee-enclave/src/worker_data.ts), [rpc.ts](../yarn-project/tee-enclave/src/rpc.ts), and [codec.ts](../yarn-project/oxide-lib/src/codec.ts). | Use the current wire protocol for the first host. Revisit fresh attestation and a dedicated challenge only if measurements justify new EIF code. |
| Registrar | [Standalone worker](../yarn-project/tee-registrar/src/main.ts) and [implementation notes](tee-registrar-implementation.md). Upstream's Lambda and `deploy-lib/register_instance.ts` supplied sequence references only. | Complete one-host run against a reviewed release, then package 6 adds fleet event handling, durable shared jobs, lifecycle hooks, lease admission and renewal, key custody, and service deployment. |
| Router | [router.ts](../yarn-project/tee-router/src/router.ts) has identity-aware forwarding. Package 5 added a [DynamoDB target view](../yarn-project/tee-router/src/target_registry.ts) and [conditional writer](../yarn-project/tee-router/src/registry_writer.ts). | Package 6 deploys the router behind the ALB, attaches its read policy, and connects the registrar to the writer; then verify ready, draining, expired, and stale-view behavior through the fleet endpoint. |

## Rollout and verification

1. **Single host:** provision one private parent, boot the reviewed EIF, verify its live attestation, register on L1 and checkpointed L2, and complete a sealed request directly through the proxy. Measure boot, registration, memory, CPU, and request latency.
2. **Fleet edge:** deploy the router and DynamoDB identity registry, admit the first host through the registrar coordinator, then add a second host. Verify unpinned selection and strict `x-oxide-tee` affinity. Exercise bad EIF SHA/PCR, stale attestation, failed L1/L2 registration, dead bridge/proxy, enclave restart, and expired registry records. Every failure must prevent or remove admission.
3. **Release transition:** deploy a new pool and EIF alongside the old pool. Confirm registration and sealed traffic, mark the old pool draining for new attestations, preserve live identity-pinned calls for a measured bounded interval, then terminate old hosts. Roll back new traffic to the old pool if the new release fails before old hosts are removed. Keep enough spare capacity during the overlap.
4. **Capacity gate:** load-test the largest supported request and concurrent operations. Choose instance type, enclave vCPU/memory, router scale, timeouts, and drain duration from measurements. Do not encode a production minimum from a placeholder benchmark.

## Fresh-session work packages

These packages can run in separate Conductor workspaces once the shared source is available in their base branch. Avoid simultaneous edits to the same package or Terraform root. Each session should read this plan and the linked code, report any mismatch, and leave a narrow, testable change.

1. **Release approval procedure:** implement a source-grounded review record and PCR0 calculation/check script for Step 4. Simulate and document the owner transaction; do not submit an approval without a real reviewed manifest and owner authorization. Own `docs/` and release-review scripts.
2. **TEE Terraform foundation:** create the dedicated VPC/platform root and reusable `tee_host_pool` module with a one-host plan. Keep registrar and router services as explicit interfaces until their artifacts exist. Own `infra/tee/`.
3. **Host runtime and packaging:** make proxy and its dependencies buildable, add manifest/EIF verification and supervised Nitro/bridge/proxy units. Own host scripts, proxy packaging, and host AMI inputs. Coordinate the release descriptor schema with the Terraform session.
4. **Registrar and existing sealed readiness:** implement a resumable standalone Portal/L2 worker using boot attestation and sealed `getAttestation`. Make the small shared Nitro parser change needed for PCR1/2 comparison. Keep the two larger enclave changes as documented experiments until first-host measurements justify them.
5. **Router and identity registry:** use DynamoDB identity leases, a bounded router snapshot, and conditional READY/DRAINING/expired writes. The code and table/policies exist; service deployment and the registrar writer integration remain in package 6.
6. **Fleet coordinator and service deployment:** turn the package 4 run-once registrar into a supervised, off-host service for all hosts. Consume and reconcile ASG lifecycle events, persist jobs and one active claim per instance, maintain launch/termination hooks, assign durable boot generations, call the package 5 registry writer only after registration and sealed liveness gates, renew or drain leases, and deploy the registrar, router, ALB, keys, IAM, networking, and alarms. The [package 6 handoff](tee-fleet-coordinator-handoff.md) gives the implementation sequence, failure cases, and acceptance checks. Own the new service/runtime code and its Terraform wiring; coordinate any edits to existing registrar, router, host, or release-lock files.

**Conductor handoff:** the package 1–5 source and these docs are uncommitted in this workspace. A new local Conductor workspace starts from `origin/main` and will not contain them automatically. Continue from this workspace or commit/share the combined base before starting an isolated package 6 workspace. Give that session the absolute path to the [package 6 handoff](tee-fleet-coordinator-handoff.md).

## Open decisions before production

- Confirm the deployed Portal/token tuple and publish a real release manifest.
- Measure and tune the chosen DynamoDB lease, probe, stale-view, and drain intervals. The router already rejects expired records without waiting for TTL cleanup.
- Build and review package 6's production supervisor, funded-key custody, chain RPC egress, TLS domain, and operator access in the dedicated VPC.
- Measure host size, pool capacity, registration duration, and drain duration.
- Define on-chain PCR0 and signer emergency response, including owner custody and whether contract changes are required for revocation.
