# Package 6 handoff: fleet coordinator and service deployment

**Goal:** Make the existing one-host registration path operate safely for a changing fleet, and put the registrar and router behind real, supervised AWS services. This is an implementation package, not a request to run a live approval or register an unreviewed release. Use an off-host, long-running coordinator; do not introduce the old upstream Lambda pattern.

## Starting point

- [Package 4](tee-registrar-implementation.md) provides `registerHost`, a run-once CLI, signed Nitro verification, Portal/L2 registration, and a sealed readiness probe. Its `FileJobStore` is local and has no distributed claim. The CLI returns an admission decision but neither controls ASG hooks nor writes the registry.
- [Package 5](tee-identity-registry.md) chose DynamoDB leases. `@oxide/tee-router/registry-writer` has conditional `admit`, `renewReady`, `drain`, `renewDraining`, and `revoke` methods; the router filters expired leases and bounds its cached view. The table and IAM policies exist, but no service role uses them yet. The [package 5 handoff](/Users/randyquaye/conductor/workspaces/oxide-poc/copy-protocol-source-files/.context/package5-handoff.md) gives its interface.
- [Host pool Terraform](../infra/tee/modules/tee_host_pool/main.tf) creates one-host ASGs with `tee-admission` (3600 seconds, default `ABANDON`) and `tee-drain` (300 seconds, default `CONTINUE`) lifecycle hooks. The parent host runs Nitro, bridge, and proxy under systemd. Those units do **not** supervise the off-host registrar.
- [Platform Terraform](../infra/tee/platform/) has the VPC, private subnets, service security groups, DynamoDB gateway endpoint, registry table, and unattached read/write policies. It does not yet create the registrar/router service runtime, ALB, lifecycle event queue, or funded-key storage.
- [Release locks](../infra/tee/releases/main.tf) pin the manifest and host artifacts. The package 4 CLI also requires a reviewed Portal deployment block, Portal bytecode hash, and L2 artifact SHA256. Those are not in the current lock; provide a reviewed, immutable source for them before unattended registration.

No approved production PCR0, live release, or deployed fleet is established by these files. A new Conductor workspace from `origin/main` will not automatically include this uncommitted source. Start from the combined working tree or commit/share it first.

For a new session, start with this file at `/Users/randyquaye/conductor/workspaces/oxide-poc/reykjavik/docs/tee-fleet-coordinator-handoff.md` and the full plan at `/Users/randyquaye/conductor/workspaces/oxide-poc/reykjavik/docs/tee-deployment-implementation-plan.md`.

## What to build

### 1. Supervised coordinator and durable state

Run the coordinator in the **private service subnet**, separate from parent hosts, with its own process supervisor, health signal, deployment artifact, logs, and restart policy. An EC2/systemd service is a suitable first version; another long-running service is acceptable if it preserves the same network and custody boundary. Keep the L1/L2 funded keys in a registrar-only secret path and attach only the permissions needed for that worker. The host role must never gain keys or registry writes.

Consume ASG launch/termination lifecycle events through EventBridge to SQS with a dead-letter queue. Treat events as prompts: Auto Scaling delivery is best effort and SQS can redeliver. Periodically compare actual ASG/EC2 state, lifecycle wait states, registration jobs, and registry rows so missed, late, and duplicated messages converge to the right result. A queue acknowledgement follows durable progress, not merely receipt of an event.

Replace the local file journal with a shared durable job store. Persist the instance, reviewed release, observed TEE identity, transaction hashes/results, boot generation, lifecycle state, and a single active claim/fencing token per instance. A coordinator restart must resume a job; two workers must not submit chain transactions or renew leases concurrently for one instance. Keep package 4's chain readback/checkpoint gates. Address its documented broadcast-before-hash-journal gap with a pre-broadcast signed-transaction journal or explicit nonce/pending-transaction reconciliation before retrying an uncertain send; a process lock alone does not close that gap.

### 2. Boot identity and launch admission

Discover the instance's current private IPv4 address, proxy port, ASG, and release from AWS and the reviewed release descriptor. Do not take those fields from an unverified event or the parent host. For the first version, mint and persist a coordinator-owned UUID for each observed `(instance ID, attested TEE address)` boot identity. Reuse it after a coordinator restart; a new attested key pair gets a new generation. This relies on the enclave generating a fresh key pair on boot. If that assumption is not reliable, add a trusted private read of the host's `/run/oxide/enclave.json` generation before admitting. Never infer continuity from an IP address.

For a launch, maintain the launch-hook heartbeat while the host and chain gates are progressing, subject to the hook's total limit and Portal's one-hour boot-attestation window. Run `registerHost` with the exact reviewed inputs. After its `admitted` result, check that the instance, release, attested identity, and active worker claim still match AWS and the host. Complete `tee-admission` only for a successful current host; then confirm the instance is `InService`, perform a fresh sealed probe, and write the first `READY` lease. A crash between hook completion and lease write is recovered by reconciliation. On failure or an expired registration window, abandon or replace the host and do not write a lease.

The current `RegistryWriter.admit` only conditions on the TEE-address row being absent or expired. That does **not** prevent a delayed former worker from admitting an old identity after its lease expires. Extend admission and renewal with an atomic check of the current per-instance generation/claim (for example, a DynamoDB transaction that checks a claim row while writing the lease). Recheck AWS and host identity at each admission boundary. The old generation must not become `READY` after replacement, even if its queued event arrives late.

### 3. Live probes, drain, and removal

While an instance is `InService`, repeat the existing HPKE-sealed `getAttestation` probe for the exact TEE identity and current generation. Call `renewReady` only after success and after confirming the instance still owns the active claim. A changed identity, failed probe, dead process, lost claim, or non-serving ASG state stops renewal and attempts `revoke`; if the writer is unavailable, the short lease must expire. The parent proxy's `/health` is not a substitute for this proof.

On planned termination, mark the current identity `DRAINING` promptly so new attestations choose another host. Keep the host alive, probe it, and call `renewDraining` only until the recorded drain deadline. After the deadline and router view bound, revoke or allow expiry and complete `tee-drain`. Heartbeat the termination hook for any chosen drain longer than its current 300-second timeout, or choose a shorter drain. An unexpected termination must stop renewal immediately and remove or expire its identity. Reconciliation must detect termination even when its event is lost.

### 4. AWS and public edge wiring

Provision the worker runtime and artifact, EventBridge rules, SQS/DLQ, durable jobs/claim store, scoped IAM, secret retrieval, private RPC egress, logs, metrics, alarms, and operator access. Attach the existing registry write policy to the registrar role and the read policy to the router role. Deploy the router as a supervised private service behind a public HTTPS ALB, with TLS/domain and a health check that distinguishes process availability from TEE admission. Wire the ALB only to routers; parent hosts remain private. Record the runtime version and reviewed release inputs in the deployment configuration. Confirm the selected chain RPCs, IAM, and network paths with a deployed plan before live registration.

## Verification and finish line

Use local fake AWS/chain/host ports first, then a staged AWS run when reviewed release and funded test-chain inputs exist. Demonstrate all of these before calling the package complete:

1. Duplicate, reordered, and missing lifecycle events converge through reconciliation; only one worker owns an instance. Restart the coordinator during L1 and L2 waits, including an uncertain transaction outcome, and show no false admission or uncontrolled duplicate submission.
2. No `READY` row appears before reviewed attestation, Portal binding, checkpointed L2 approval, sealed probe, successful launch-hook completion, and current `InService` state. A late former worker cannot admit or renew an old generation after a replacement.
3. A restart at the same private IP, failed probe, worker crash, or registry outage removes the identity or lets it expire within the measured bound. New unpinned requests exclude `DRAINING`; pinned requests reach only their original live identity until the deadline.
4. A real launch and termination hook complete or fail as intended, with heartbeat/timeout behavior observed. Show the router behind HTTPS ALB, IAM isolation between registrar/router/host, and enough telemetry to identify stuck jobs, queue backlog, expiring leases, and hosts with no routable identity.

Record measured boot, L1/L2 registration, probe, scan, and drain times. Choose lease/probe/drain values from those measurements. Keep the deferred fresh-attestation and dedicated challenge RPC experiments in `.context/todos.md`; they are not prerequisites for this package unless the first-host evidence shows the existing sealed probe is insufficient.

AWS references: [Auto Scaling lifecycle hooks](https://docs.aws.amazon.com/autoscaling/ec2/userguide/lifecycle-hooks.html), [Auto Scaling EventBridge delivery](https://docs.aws.amazon.com/eventbridge/latest/ref/events-ref-autoscaling.html), and [SQS visibility and redelivery](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-visibility-timeout.html).
