# Package 6: fleet coordinator architecture and deployment notes

This is the implemented first version of the package 6 design. It is **not a live approval**: there is no reviewed production PCR0, funded deployment secret, image digest, TLS certificate, or staged fleet evidence in this repository.

## Runtime boundary

The registrar is a single supervised ECS Fargate service in the private service subnets. The service uses one task during normal operation; a replacement task takes over after its predecessor stops. Its task role can read AWS host state, manage the two lifecycle hooks, read pinned S3 release objects, mutate the fleet journal and identity registry, and consume lifecycle events. Only its separate execution role can inject the funded secret. Router tasks have a separate role with registry read and byte-budget access. Parent hosts have neither funded keys nor registry writes. The public ALB targets only the two private router tasks.

EventBridge sends launch and termination lifecycle events to SQS with a DLQ. An event supplies only an instance ID as a wake-up hint. The worker re-reads ASG membership, lifecycle state, EC2 private IP and release tag from AWS. Every 20 seconds it scans the configured ASGs, durable claims, jobs, and registry leases; this is how lost events and orphan rows converge. Queue messages are deleted after the worker has processed or handed off the current state. Receipt visibility is extended during a long registration.

## Identity and durable state

The claim table has one row per instance. `Owner`, monotonically incremented `Fence`, and `ClaimExpiresAt` identify the active claimed worker. The row also holds the current attested TEE address, a fingerprint of all four attested public-key coordinates, coordinator-minted UUID boot generation, release, phase, drain deadline, and last probe. A different attested key pair gets a new generation; the same pair reuses its generation after a coordinator restart. This relies on the enclave's fresh boot keys in `tee-enclave/src/worker_data.ts`.

The job table retains the package 4 chain journal per `(instance, TEE address)`. Every save checks the active claim in a DynamoDB transaction. Registry admission, renewal, drain, and revoke each transactionally check the same claim row and generation. A former worker cannot write `READY` after the instance claim moves on. Reconciliation removes old lease rows only when a transaction confirms the current claim no longer names that generation. DynamoDB TTL is cleanup; routing uses the lease timestamp and a bounded registry view.

L1 registration now signs and journals the exact raw transaction and hash **before** broadcast. A restart resends that same transaction, which cannot create a second transaction hash. L2's current Aztec wallet API returns the hash after its send. The registrar journals a broadcast intent before entering that call. If the worker dies before the hash is recorded, it checks the checkpointed signer state on restart and does not submit again while the outcome is uncertain. An unresolved intent requires operator nonce/pending-transaction reconciliation or a replacement host; it never grants a lease by itself. L1 certificate staging still uses cached chain readback for idempotency and needs staged concurrency evidence before broad fleet scale.

## State transitions

| AWS state | Coordinator action | Registry result |
| --- | --- | --- |
| `Pending:Wait` | Heartbeat `tee-admission`, verify the reviewed attestation, resume/register on both chains, sealed probe, recheck AWS and claim, then complete the hook. | No lease yet. |
| `Pending:Proceed` | Wait for AWS to report `InService`. | No lease. |
| `InService` after a completed hook | Recheck the durable `admitted` job and exact identity, make a fresh sealed probe, then admit. | First `READY` lease. |
| `InService` with `READY` | Recheck AWS, identity, and claim; make a fresh sealed probe. Renew, or readmit an expired lease after checking the admitted job. | Short `READY` lease. |
| `Terminating:Wait` | Mark `DRAINING`, heartbeat, probe and renew only to the drain deadline; wait the router view bound, revoke, complete `tee-drain`. | No new unpinned selection; pinned requests have a bounded window. |
| Gone or `Terminating:Proceed` | Stop renewal and revoke, or let the short lease expire if the registry is unavailable. | No live identity after the measured bound. |

The initial configuration uses a 90-second lease, 20-second scan, 120-second drain, and 25-second router view bound. Those values are provisional. The staged run must record boot, L1/L2, probe, scan, and drain timing and choose final values from the measurements. The 120+25-second drain fits within the current 300-second termination hook timeout.

## Review decision: registration concurrency (26 September 2026)

For the initial one- or two-host fleet, keep one registrar task and serialize complete chain registrations through its in-process queue. Defer parallel submissions and shared-account nonce management until measured registration times show a need for them. Host observation, claim heartbeats, and lifecycle-hook heartbeats may continue concurrently while a host waits.

**Queue-expiry follow-up implemented locally (26 September 2026):** a waiting launch has a cancellable registration-slot deadline. An expired waiter leaves the queue promptly even if the active registration stalls. Before registration or an expiry decision, the coordinator re-reads AWS lifecycle, release, private IP, live attested identity, and the fenced claim. It checks the durable L1 journal and Portal binding before abandoning, so a journaled exact transaction or finalized binding can resume after the safe window. When a new L1 submission is still needed, it records a specific `FAILED` reason and completes the current `tee-admission` hook with `ABANDON`; no `READY` lease follows. The registrar also raises a structured expiry after certificate staging or transaction preparation before broadcast. Queue wait and expiry are logged. Local two-instance, restart, and staging-expiry tests pass. Queue and registration timing still need measurement during a staged AWS launch; this does not increase throughput.

## Review decision: uncertain chain submissions (26 September 2026)

For the initial small fleet, accept fail-closed recovery and the possibility of operator investigation or host replacement. Reuse a journaled signed L1 registration transaction after a restart. If an L2 send may have happened but its hash was not recorded, read back checkpointed signer state and do not submit another transaction while its outcome is uncertain. An uncertain intent never grants a `READY` lease. This acceptance does not make L1 certificate staging fully journaled; its readback-based recovery and the uncertain-send path still need staged failure evidence before production use.

## Review decision: boot identity (26 September 2026)

Use the enclave's fresh, attested signing and encryption keys to distinguish boots. Keep the coordinator-minted generation for the same observed keys across registrar restarts; treat changed keys as a new identity. An in-service enclave restart invalidates its old lease and replaces the host instead of registering the new keys in place. Do not require a separate host-reported boot ID for the initial fleet. This matches upstream's key-change and replace policy; upstream also keeps a local boot-key capture for its host watchdog. A staged enclave-restart test must confirm that new keys appear, the old lease stops routing, and the ASG replaces the host.

## Deployment inputs and sequence

The `infra/tee/services` stack requires immutable router and registrar image digests, a TLS certificate and Route 53 zone, an alarm SNS topic, and a reviewed release descriptor for each ASG. Each descriptor pins the manifest and L2 artifact to an S3 version and SHA256 and records the reviewed Portal deployment block and code hash. The worker verifies the bytes again on startup. The platform stack needs the reviewed RPC destination CIDRs before registration can reach either chain.

1. Review the release descriptor, build both images, and record their digests. Apply the platform endpoint, security-group, and registry-policy changes. Run a service-stack plan with the exact reviewed inputs.
2. Create the services stack with its default zero registrar tasks and seed its Secrets Manager JSON secret with `L1_RPC_URL`, `L1_PRIVATE_KEY`, `AZTEC_NODE_URL`, `AZTEC_OPERATOR_SECRET`, and `AZTEC_OPERATOR_SALT`. Terraform creates only the encrypted secret path, never its value. Set `registrar_desired_count = 1` after the secret exists.
3. Exercise duplicate, reordered, and missing events using fake AWS/chain/host ports. Then run a staged real launch and termination using a reviewed test release and funded test-chain accounts. Confirm the ALB certificate/domain, IAM paths, hook heartbeats, and alarms.

The service stack exposes a read-only operator policy, queue and DLQ, CloudWatch logs, ECS task alarms, and metrics for stuck jobs, expiring lease candidates, and InService hosts with no recent routable identity. It does not publish a release or approve a PCR0.
