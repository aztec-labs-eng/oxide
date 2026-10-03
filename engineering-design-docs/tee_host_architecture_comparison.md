# TEE host and fleet architecture comparison

Draft design comparison. This document shows the proposed recovery design, the implementation in this POC fork, and upstream Oxide. Each section has the same two diagrams: a component and request path, then an enclave failure and replacement path. The diagrams describe source code, not a claim about which AWS resources are currently deployed.

The proposed design keeps the fork's verified release, attestation, and bounded routing leases. It adds independent host failure reporting and a safe way to run more than one registrar worker. It does not change the enclave signer protocol.

The fork baseline is commit cf6d1ede with the current workspace's deployment directory rename. The upstream baseline is aztec-labs-eng/oxide commit [8ce12f5e](https://github.com/aztec-labs-eng/oxide/tree/8ce12f5e317ef7eb9c822e6eafb8da2a9220466b). A dashed arrow in the proposed component diagram marks added behavior.

## Proposed architecture

### Components and request path

~~~mermaid
flowchart LR
  Client["Client"] --> Router["Fleet router"]
  Router -->|"reads fresh lease"| Registry[("DynamoDB identity registry")]
  Router -->|"forwards ciphertext"| Proxy["Host proxy"]
  Proxy --> Enclave["Nitro enclave"]

  subgraph Host["Each EC2 Nitro host"]
    Bootstrap["boot-tee prepare<br/>verify host record, EIF, PCRs, bundles"] --> Supervisor["Supervisor<br/>one enclave, no restart"]
    Supervisor --> Enclave
    Watchdog["New host watchdog"] -.->|"checks unit and Nitro identity"| Supervisor
    Watchdog -.->|"real attestation RPC"| Proxy
  end

  Watchdog -.->|"report Unhealthy or ABANDON"| ASG["Auto Scaling group"]
  ASG -->|"lifecycle event"| Events["EventBridge and SQS"]
  Events --> WorkerA["Registrar worker A"]
  Events --> WorkerB["Registrar worker B"]
  WorkerA --> Claims[("Fenced per-instance claims")]
  WorkerB --> Claims
  WorkerA -->|"attest, sealed probe, renew"| Registry
  WorkerB -->|"attest, sealed probe, renew"| Registry
  WorkerA --> Sender[("Shared L1 sender lock and transaction journal")]
  WorkerB --> Sender
  WorkerA -->|"register signer"| Portal["L1 portal and L2 token"]
  WorkerB -->|"register signer"| Portal
~~~

The host watchdog only reports local failure to Auto Scaling. The registrar remains the authority for an admitted identity and its routing lease. The host cannot write the identity registry or register a signer. The router checks both the freshness of its registry view and each lease's expiration on every routing decision.

### Enclave failure and replacement

~~~mermaid
sequenceDiagram
  autonumber
  participant E as Nitro enclave
  participant W as Host watchdog
  participant K as Registrar workers
  participant D as Identity registry
  participant R as Router
  participant A as Auto Scaling
  participant N as Replacement enclave

  Note over W,K: Independent failure detectors
  E-->>W: Supervisor exits or RPC stops answering
  par Local recovery
    W->>A: Mark InService host Unhealthy
  and Routing safety
    K->>E: Attestation and sealed probe
    E-->>K: Probe fails
    K->>D: Revoke identity or stop renewing lease
  end
  R->>D: Refresh view and check lease time
  R-->>R: Stop selecting old identity
  A->>A: Launch replacement under admission hook
  A->>N: Boot fresh enclave
  K->>N: Attest, register, and sealed probe
  Note over K,R: New keys become routable only after fresh admission
~~~

If the registrar is down, the host can still report itself unhealthy. The replacement remains in its launch hook until admission succeeds or the hook abandons it. The old identity ceases to route when its existing lease expires, even if no worker can revoke it. Healthy identities also stop routing when their leases expire without registrar renewal. The watchdog restores independent failure reporting to Auto Scaling; it does not keep the fleet available through a registrar outage. The design preserves fail-closed routing and needs registrar continuity for availability.

### Host watchdog pseudocode

The enclave generates a signing key and an HPKE encryption key at boot. The host pins all four public-key coordinates from the first boot attestation for comparison. `getAttestation` returns that stored boot document, so a matching plaintext response alone can be replayed and does not prove current possession of the keys. The watchdog also performs a fresh HPKE-sealed probe against the pinned encryption key. This proves that the current RPC path can decrypt and answer with that key; it does not exercise a signing operation with the separate signing key. This is a local self-health signal; the off-host registrar still verifies the Nitro certificate chain, PCRs, and sealed response before admission and renewal. A compromised host can lie about its own health, so only the off-host check and expiring routing lease protect admission against it. Planned termination must not be mistaken for failure.

~~~ts
every(10_000, async () => {
  const lifecycle = await imdsV2.targetLifecycleState();
  if (lifecycle.startsWith("Terminating")) return;

  if (!systemd.active("oxide-tee-enclave") ||
      !bootTee.statusMatchesPinnedGeneration()) {
    return reportFailure("supervisor or Nitro identity changed");
  }

  try {
    const attestation = await localProxy.getAttestation({ timeoutMs: 5_000 });
    if (allFourPublicKeysFingerprint(attestation) !== pinnedBootFingerprint) {
      return reportFailure("enclave keys changed");
    }
    await localProxy.probeSealedAttestation(pinnedBootAttestation, { timeoutMs: 5_000 });
    consecutiveRpcFailures = 0;
  } catch {
    consecutiveRpcFailures += 1;
    if (consecutiveRpcFailures >= 3) {
      await reportFailure("three failed enclave RPC probes");
    }
  }
});

async function reportFailure(reason: string) {
  emitAlarmAndLog(reason);
  const lifecycle = await imdsV2.targetLifecycleState();
  if (lifecycle === "Pending:Wait") {
    await autoscaling.completeLifecycleAction("tee-admission", "ABANDON");
  } else if (lifecycle === "InService") {
    await autoscaling.setInstanceHealth(myInstanceId(), "Unhealthy", {
      shouldRespectGracePeriod: false,
    });
  }
  // Retry a failed AWS report. Never restart the enclave with new keys.
}
~~~

The launch descriptor would need the ASG and hook identifiers, and the host role would need narrowly scoped Auto Scaling actions. A failed health report needs retries and an alarm. The watchdog should be packaged in the measured host runtime bundle, leaving the enclave image unchanged.

### Registrar failover pseudocode

The current [FleetStore](../yarn-project/tee-registrar/src/fleet_store.ts) already fences one worker's claim on an instance. The following claim duration, heartbeat, worker count, and shared sender lock are proposed values and changes. They require load and failure testing before use.

~~~ts
for (const instance of observedInstances) {
  const claim = await fleetStore.acquire(instance.id, workerId, 30_000);
  if (!claim) continue;
  const stopHeartbeat = heartbeatClaim(claim, 5_000);

  try {
    if (instance.lifecycle === "InService") {
      const attestation = await verifyReviewedHost(instance);
      await sealedProbe(instance, attestation);
      await registry.renewReady(
        instance.identity, claim.fence, 90_000
      );
    } else if (instance.lifecycle === "Pending:Wait") {
      await registerUnderSenderLock(instance, claim);
    } else if (instance.lifecycle === "Terminating:Wait") {
      await drainOrRevokeAndCompleteHook(instance, claim);
    }
  } finally {
    stopHeartbeat();
  }
}
~~~

Two workers may probe different hosts under separate per-instance claims. They must also serialize use of the funded L1 sender during registration. The current registration slot lives in one process. A distributed lock alone cannot undo an L1 transaction already broadcast by a worker that later loses its lock. The current journal already persists the signed `registerTee` transaction before broadcast and can rebroadcast those exact bytes after takeover; certificate staging sends are not journaled the same way, and L2 broadcast has an explicit uncertain-outcome marker. Full active-active admission needs recovery for those remaining side effects.

Using a distinct funded L1 key for each worker would remove the nonce collision **between those two keys**, but the current ECS service gives every replica the same task definition and secret. Separate key-bound services or a fenced key allocator would be needed. ECS rolling deployment may overlap old and new tasks that share a key. Distinct keys also do not resolve per-host takeover after a worker stalls, shared L2 operator submissions, or the current journal's deliberately unresolved L2 broadcast outcome. A narrower availability option is two workers for attestation, liveness, and routing-lease renewal, with one serialized registration worker. That keeps healthy hosts routable during admission-worker failure while accepting delayed replacement admission; it avoids active-active L1 submission entirely.

~~~ts
async function registerUnderSenderLock(instance, instanceClaim) {
  const senderClaim = await senderLocks.acquire(fundedAccount);
  try {
    await assertCurrentInstanceClaim(instanceClaim);
    const job = await journal.load(instance.registrationId);

    if (job.signedTransaction) {
      await reconcileReceiptOrRebroadcastSameBytes(job.signedTransaction);
    } else {
      const nonce = await reconcileSenderNonceAndEarlierIntents();
      const signed = await signRegistrationAtNonce(instance, nonce);
      await journal.saveSignedIntent(instance.registrationId, senderClaim.fence, signed);
      await broadcast(signed);
    }

    await verifyL1AndL2Completion(instance);
    await sealedProbeBeforeAdmission(instance);
    await completeLaunchHookAndPublishLease(instance);
  } finally {
    await senderLocks.release(senderClaim);
  }
}
~~~

The transaction journal must reconcile an earlier pending intent before assigning the account's next nonce. This is the external side effect a DynamoDB fencing token cannot stop after a stale process has already sent it.

## Current POC fork

### Components and request path

~~~mermaid
flowchart LR
  Client["Client"] --> Router["Fleet router on ECS"]
  Router -->|"polls every 10 seconds"| Registry[("DynamoDB identity registry")]
  Router -->|"forwards ciphertext"| Proxy["Host proxy"]
  Proxy --> Enclave["Nitro enclave"]

  subgraph Host["Each EC2 Nitro host"]
    Catalog[("S3 host record, EIF, runtime and proxy bundles")] --> Bootstrap["User data and boot-tee prepare<br/>verify hashes and EIF PCR0, PCR1, PCR2"]
    Bootstrap --> Supervisor["boot-tee supervisor<br/>Nitro-assigned CID, no restart"]
    Supervisor --> Enclave
  end

  ASG["Auto Scaling group<br/>EC2 health check"] --> Events["EventBridge and SQS"]
  Events --> Registrar["Registrar on ECS<br/>configuration permits 0 or 1 task"]
  Registrar --> Claims[("DynamoDB claims and jobs")]
  Registrar -->|"attestation and sealed probe"| Proxy
  Registrar -->|"register signer"| Portal["L1 portal and L2 token"]
  Registrar -->|"sealed probe and lease renewal"| Registry
  Registrar -->|"SetInstanceHealth on failure"| ASG
~~~

User data verifies the host record and the runtime and proxy bundles before installing code. The supervisor verifies the EIF SHA256 and PCR measurements, starts one enclave without debug mode, and watches Nitro state every two seconds. The registrar admits only a reviewed release after registration and a sealed probe. Its default scan interval is 20 seconds, and the routing lease defaults to 90 seconds. These are code defaults, not measured production timings.

### Enclave failure and replacement

~~~mermaid
sequenceDiagram
  autonumber
  participant E as Nitro enclave
  participant S as boot-tee supervisor
  participant K as Registrar task
  participant D as Identity registry
  participant R as Router
  participant A as Auto Scaling

  E-->>S: Enclave stops
  S->>S: Detect stopped Nitro ID within polling loop
  S-->>S: Terminate enclave and exit, Restart=no
  Note over S,A: EC2 health check alone does not test the enclave app
  alt Registrar is running
    K->>E: Recurring attestation and sealed probe
    E-->>K: Probe fails
    K->>D: Revoke old identity
    K->>A: SetInstanceHealth Unhealthy
    A->>A: Replace under launch and drain hooks
  else Registrar is unavailable
    D-->>R: Existing lease eventually expires
    R-->>R: Reject expired identity
    Note over A: Dead app may remain on an EC2 healthy instance
  end
~~~

The registrar currently replaces an InService host after one failed live probe. If revocation fails, the short lease bounds routing exposure. During normal termination it marks an identity DRAINING, keeps probing it, then revokes it after the drain deadline and router view window.

## Upstream Oxide

### Components and request path

~~~mermaid
flowchart LR
  Client["Client"] --> Router["Fleet router on Fargate"]
  Router -->|"polls Cloud Map"| CloudMap[("Cloud Map identity and health")]
  Router -->|"forwards ciphertext"| Proxy["Host proxy"]
  Proxy --> Enclave["Nitro enclave"]

  subgraph Host["Each EC2 Nitro host"]
    EIF[("S3 EIF and boot bundle<br/>ECR proxy image")] --> Boot["fleet_boot.sh<br/>EIF SHA256 check and boot key capture"]
    Boot --> Unit["systemd one-shot Nitro launch<br/>fixed CID 16"]
    Unit --> Enclave
    Probe["fleet_probe.sh timer<br/>real getAttestation RPC"] --> Proxy
    Drain["fleet_drain.sh"] --> CloudMap
  end

  ASG["Auto Scaling group"] -->|"launch event"| Lambda["Per-version registrar Lambda"]
  Lambda -->|"fetch attestation"| Proxy
  Lambda -->|"register signer"| Portal["L1 portal and L2 token"]
  Lambda -->|"admit identity"| CloudMap
  Probe -->|"mark Unhealthy after failure"| CloudMap
  Probe -->|"SetInstanceHealth"| ASG
~~~

Upstream builds the EIF before the host launches and downloads that measured artifact at boot. The host unit launches at CID 16 and has Restart=on-failure for a failed one-shot launch command. A later enclave crash need not fail that unit; the host probe supplies runtime liveness detection. The boot script captures the enclave's public key. The registrar Lambda handles launch admission, while host scripts handle recurring health and planned drain.

### Enclave failure and replacement

~~~mermaid
sequenceDiagram
  autonumber
  participant E as Nitro enclave
  participant U as systemd and host probe
  participant C as Cloud Map
  participant R as Router
  participant A as Auto Scaling
  participant L as Registrar Lambda
  participant N as Replacement enclave
  participant P as L1 portal and L2 token

  E-->>U: Enclave stops or RPC hangs
  Note over E,U: A one-shot unit can remain active after a later enclave crash
  Note over E,U: Restart=on-failure only retries a failed launch command
  loop Probe timer every 10 seconds
    U->>E: Plain getAttestation through host proxy
    E-->>U: No reply or changed public key
  end
  U->>C: Set custom health UNHEALTHY
  U->>A: SetInstanceHealth Unhealthy
  A->>A: Launch replacement instance
  A->>L: Launch lifecycle event
  A->>N: Boot fresh enclave
  L->>N: Fetch new attestation
  L->>P: Register new signer on L1 and L2
  L->>C: Admit new identity
  Note over R,C: New attestations exclude unhealthy targets after refresh
  Note over R,C: Pinned calls may still resolve an unhealthy target in the view
~~~

The upstream probe condemns a host after three consecutive RPC failures or one changed public key. Its router selects only healthy, non-draining targets for a new attestation, but an address-pinned request resolves a matching target even if Cloud Map marks it unhealthy. Its registry retains the last successful Cloud Map snapshot across later discovery failures, so this diagram does not claim immediate route removal during a Cloud Map outage.

## Differences that drive the recommendation

| Concern | Upstream | Current fork | Proposed |
| --- | --- | --- | --- |
| EIF and host artifact verification | EIF SHA256 at boot; boot bundle and proxy image staged separately | Content-addressed host record and bundles; EIF SHA256 and PCR0, PCR1, PCR2 checked before launch | Keep current verification |
| Nitro process | Fixed CID 16; one-shot launch retries on command failure; host probe detects later crash | Nitro-assigned CID; supervisor checks process state; no restart | Keep current supervisor |
| Liveness signal | Host probes plaintext attestation; three failures or changed key reports to ASG | Registrar probes attestation and a sealed request; one failed live probe requests replacement | Keep sealed registrar probe; add independent host failure reporting |
| Routing authority | Cloud Map health and attributes; router caches last good snapshot | Fenced DynamoDB identity leases; router checks expiry and view age | Keep bounded leases and fenced writes |
| Registrar availability | Per-version launch Lambda; host probe independent | One ECS task at most; its absence stops lease renewal | Two workers with shorter claim takeover and shared L1 sender coordination |
| Planned drain | Host marks Cloud Map DRAINING, waits, deregisters | Registrar marks lease DRAINING and completes termination after bounded window | Keep current bounded drain |

The proposed host watchdog restores one useful upstream property: ASG learns about a dead enclave even when the registrar is unavailable. It does not give the host authority to admit identities. The proposed workers address the opposite failure mode: a healthy fleet losing all leases because its only registrar task is unavailable.

## Validation required before implementation

1. Unit and fault-injection tests: failed supervisor, hung RPC, changed boot key, intentional termination, failed Auto Scaling API call, worker crash, lost claim, and a crash just before and just after L1 broadcast.
2. Timing tests: another worker must take over the per-instance claim and complete a sealed probe before a healthy identity's 90-second lease expires under the expected failure conditions. The proposed 30-second claim is a target, not a measured guarantee.
3. Nitro staging test: build and measure a new host release, then verify that a replacement receives new keys and cannot reuse the old routing identity. Compare EIF PCRs against the prior approved release; do not assume a code refactor preserves them.
4. Availability test: run two admitted hosts across zones with replacement capacity. Confirm that failure of one host or one registrar task leaves at least one routable identity. A shared registry outage remains a separate fail-closed event.

## Source map

Current fork: [boot-tee](../tee-host/bin/boot-tee), [host services](../tee-host/systemd/oxide-tee-enclave.service), [host bootstrap](../infra/tee/modules/tee_host_pool/user_data.sh.tftpl), [Auto Scaling group](../infra/tee/modules/tee_host_pool/main.tf), [registrar coordinator](../yarn-project/tee-registrar/src/fleet_coordinator.ts), [registrar scan](../yarn-project/tee-registrar/src/fleet_main.ts), [claim store](../yarn-project/tee-registrar/src/fleet_store.ts), [router registry](../yarn-project/tee-router/src/target_registry.ts), and [service settings](../infra/tee/services/variables.tf).

Upstream at 8ce12f5e: [fleet overview](https://github.com/aztec-labs-eng/oxide/blob/8ce12f5e317ef7eb9c822e6eafb8da2a9220466b/enclave/fleet/README.md), [boot](https://github.com/aztec-labs-eng/oxide/blob/8ce12f5e317ef7eb9c822e6eafb8da2a9220466b/enclave/fleet/fleet_boot.sh), [probe](https://github.com/aztec-labs-eng/oxide/blob/8ce12f5e317ef7eb9c822e6eafb8da2a9220466b/enclave/fleet/fleet_probe.sh), [drain](https://github.com/aztec-labs-eng/oxide/blob/8ce12f5e317ef7eb9c822e6eafb8da2a9220466b/enclave/fleet/fleet_drain.sh), [Nitro unit](https://github.com/aztec-labs-eng/oxide/blob/8ce12f5e317ef7eb9c822e6eafb8da2a9220466b/enclave/systemd/oxide-tee-enclave.service), [registrar Lambda](https://github.com/aztec-labs-eng/oxide/blob/8ce12f5e317ef7eb9c822e6eafb8da2a9220466b/yarn-project/tee-registrar/src/registrar_handler.ts), and [router registry](https://github.com/aztec-labs-eng/oxide/blob/8ce12f5e317ef7eb9c822e6eafb8da2a9220466b/yarn-project/tee-router/src/target_registry.ts).

AWS behavior relevant to the proposal: [Auto Scaling custom health](https://docs.aws.amazon.com/autoscaling/ec2/userguide/set-up-a-custom-health-check.html) and [DynamoDB distributed locking](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/BestPractices_DistributedLocking.html).
