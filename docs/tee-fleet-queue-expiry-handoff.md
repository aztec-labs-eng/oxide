# Package 6 handoff: finish registration queue expiry

**Workspace:** `/Users/randyquaye/conductor/workspaces/oxide-poc/reykjavik`  <br>
**Target branch for comparison:** `origin/main`  <br>
**Status on 26 September 2026:** Package 6 is a local, uncommitted first draft. Nothing has been deployed or independently reviewed. A fresh Conductor workspace from `origin/main` will not contain this combined packages 1–6 working tree. Work in this workspace, or explicitly transfer the source before starting elsewhere. Do not clean or reset the tree: it also contains earlier uncommitted package work.

## Read first

1. [Package 6 handoff](tee-fleet-coordinator-handoff.md) for the original requirements and finish line.
2. [Package 6 architecture](tee-fleet-coordinator-architecture.md), especially the three dated review decisions.
3. [Fleet coordinator](../yarn-project/tee-registrar/src/fleet_coordinator.ts), [registration flow](../yarn-project/tee-registrar/src/registrar.ts), and [registration-window check](../yarn-project/tee-registrar/src/verification.ts).
4. [Coordinator tests](../yarn-project/tee-registrar/src/fleet_coordinator.test.ts) and [registrar tests](../yarn-project/tee-registrar/src/registrar.test.ts).

## Decisions already made with the user

- Keep one ECS registrar task and serialize complete chain registrations for the initial one- or two-host fleet. Defer parallel funded-account nonce management unless staged timings show a need for it.
- Keep fail-closed recovery for uncertain L2 sends. Manual investigation or host replacement is acceptable for now. Do not add an automatic duplicate send.
- Use the enclave's fresh attested signing and encryption keys to define boot identity. A changed identity on an in-service host leads to lease removal and instance replacement. No separate host-reported boot ID is required now. Upstream also uses key change and instance replacement.
- Treat the current 20-second scan, 90-second lease, 120-second drain, and 25-second router-view values as provisional. The timing experiment is recorded in [`.context/todos.md`](../.context/todos.md); do not tune them without staged measurements.

**The only agreed runtime change from this review is the queue-expiry fix below.** Include its focused tests and any small logging needed to observe the outcome. Do not broaden this task into parallel transaction submission, a new boot protocol, or deployment.

## Current queue-expiry bug

`FleetCoordinator.launch()` verifies the boot attestation and checks its age **before** entering the `registrationTail` queue. Two different instances can reach that queue concurrently. The first runs the whole `registerHost()` flow; the second waits while its launch-hook and claim heartbeats continue. The enclave returns the same boot attestation throughout that boot. Portal permits a one-hour-old document, and `assertRegistrationWindow()` reserves a ten-minute margin, so a *new* L1 registration must start within 50 minutes of the attestation timestamp.

If the second instance passes the early check but ages out while waiting, `registerHost()` eventually throws from its later age check. The coordinator treats this as a general processing error, leaving the event/scan to retry the same expired boot instead of cleanly abandoning the launch. The early age check also abandons an aged boot without first distinguishing a new L1 submission from recovery of an L1 registration already submitted or finalized.

Relevant code: `fleet_coordinator.ts` `process()` and `launch()` (currently around lines 104–160 and 206–236), `registrar.ts` `registerHost()` (around lines 98–153), `verification.ts` `assertRegistrationWindow()` (around lines 29–31 and 66–70), and the 3600-second launch hook in `infra/tee/modules/tee_host_pool/main.tf`.

## Required behavior

1. A host waiting for the registration slot must not begin a **new** L1 registration after its safe attestation window. Track queue wait and the boot attestation deadline. If the deadline passes while waiting, resolve the launch promptly rather than leaving it behind a long or stuck first registration. A cancelled/expired waiter must not block later waiters or leak the queue slot.
2. Before starting registration after a wait, re-read the instance's AWS lifecycle, release, private IP, live attested identity, and active fenced claim. Do not submit chain writes for an instance that has changed, lost its claim, or left `Pending:Wait`.
3. On confirmed expiry where a new L1 registration is still needed, record a specific durable failure, complete the **current** `tee-admission` hook with `ABANDON`, and never grant a `READY` lease. The ASG replacement gets a fresh boot attestation. Handle expiry during L1 certificate staging as the same explicit outcome. Use a typed/structured expiry signal rather than matching error text.
4. Preserve recovery when an L1 transaction was already submitted or finalized before the window closed. Consult the durable job and authoritative chain readback as needed; do not discard successful work solely because the document is now old. If the submission outcome is uncertain, retain the existing fail-closed behavior: no second transaction and no lease from an intent alone.
5. Keep the single-task chain-registration serialization. The first host's registration must be able to finish while a queued host expires. Hook/claim heartbeats and SQS visibility handling must remain sound during the wait and exit.

Choose the smallest safe implementation that meets these outcomes. In particular, coordinate deadline cancellation with the queue's `finally` release and avoid an `ABANDON` based on stale AWS or claim observations. A repeatedly retried expired launch is not a completed fix.

## Focused verification

- Extend the fake coordinator setup to model **two distinct instance IDs**, independent claims/jobs, controllable attestation timestamps, and a deferred first registration. The current duplicate-prompt test only covers one instance.
- Both launches should finish, one registration at a time, when the first releases the slot before the second's deadline.
- When the second ages out while queued, it should abandon promptly, record the reason, never call its registrar or registry admission, and leave the queue usable by a later launch. Use a fake clock or controlled scheduler; do not make tests wait 50 real minutes.
- Cover a deadline crossed during L1 staging, and an aged restart whose L1 registration was already finalized or durably submitted. Verify that recovery does not sign a different L1 transaction or falsely abandon a recoverable job; rebroadcasting the exact journaled raw transaction remains allowed.
- Cover an AWS lifecycle/identity/claim change during the wait. Verify no stale hook completion, chain submission, or `READY` lease.
- Build and run focused tests from `yarn-project`: `yarn workspace @oxide/tee-registrar build` and `yarn workspace @oxide/tee-registrar test`. Run a broader check only if the change crosses another package boundary. Update the architecture note to mark this follow-up implemented only after its tests pass.

## Handoff result to report

State exactly what changed, how an expired waiter exits, how previously submitted L1 work resumes, which two-instance and restart tests passed, and what remains unverified without a staged AWS launch. The timing experiment and independent review are still outstanding; do not call Package 6 complete from local tests alone.
