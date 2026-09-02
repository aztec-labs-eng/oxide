# Resolver gateway provisioned concurrency

## Problem

The resolver gateway uses on-demand Lambda environments. Cache hits avoid proofs, but new environments still start the container and open connections. PR #645 must deploy first. Its staging measurements will replace estimates.

## Goal

Keep three initialized gateway environments. Accept cold spillover. Preserve warm cutover and automatic rollback.

## Design

1. **Fixed pool.** Keep three provisioned environments by default. `PROVISIONED_CONCURRENCY` overrides it. Recalculate from measured cache-hit concurrency after PR #645 deploys.
2. **Version and alias.** Publish one Lambda version after each function update. A stable `live` alias identifies the served version because provisioned concurrency cannot target `$LATEST`.
3. **Alias-qualified invocation.** API Gateway targets `live`. The stage owns both invoke permissions and leaves the unused unqualified permission in place for rollback.
4. **Pool-first cutover.** Allocate the new version's pool and wait for `READY` before moving `live`. Keep the previous pool until public smoke passes.
5. **Bounded failure.** An allocation failure leaves `live` unchanged. A smoke failure restores `live` with the cutover revision, then deletes the new allocation.
6. **Safe cleanup.** Re-read `live` after the smoke test. Delete only the recorded previous allocation, and only when `live` still targets the new version.
7. **Owned deploy lock.** Use the existing deployment-env manifest bucket. Acquire `resolver-gateway/deploy-lock` with a conditional put before any `$LATEST` mutation. An exit trap releases only an owner-matched lock. Never steal a lock by age. An operator removes an abandoned lock after confirming its run stopped.
8. **Concurrent deploys.** The workflow also serializes gateway stages by deployment environment. Alias updates use `RevisionId` compare-and-swap. A conflict exits without cleanup.
9. **Spillover.** Requests above the fixed pool use ordinary on-demand environments. Existing API Gateway throttles and reserved concurrency remain the request and spend limits.
10. **No proof warm-up.** Provisioned startup does not generate a throwaway proof. Cache hits do not need the prover. A cache miss accepts first-proof initialization.

The following invariants define the MVP:

- **INV-1:** `live` moves only after the new allocation reports `READY`.
- **INV-2:** A failed post-cutover smoke restores the prior `live` target.
- **INV-3:** Cleanup never deletes the allocation used by `live`.
- **INV-4:** Pool exhaustion causes on-demand spillover, not request rejection by this design.

## Cost

Three environments at 10,240 MB cost about 330 USD monthly before invocation costs. The old N=11–14 estimate used inline-proof latency and no longer applies after PR #645.

## Implementation

### Infrastructure (Terraform)

- Add a `use_alias` input to the resolver-gateway module. When enabled, the API Gateway integration targets the `live` alias ARN.
- Add an alias-existence data lookup when `use_alias` is true. Fail the apply before traffic changes when `live` does not exist.
- Grant the deploy role `PublishVersion`, alias read/write, and provisioned-concurrency read/write/delete actions.
- Change deployment workflow concurrency from deployment environment plus version to deployment environment. This serializes changes to the shared gateway.
- Pass the existing deployment-env manifest bucket to the stage script. The deploy role already has object read, write, and delete access.
- Do not add provisioned-concurrency SSM state, integration-id plumbing, capacity checks, or new alarms in the MVP.

### Stage script (`deploy/resolver-gateway-stage.sh`)

Add `PROVISIONED_CONCURRENCY`, with a default of three, `DEPLOY_LOCK_BUCKET`, and `BOOTSTRAP_ALIAS`.

Bootstrap mode acquires the lock and publishes the current `$LATEST` state. If no change exists, it selects the highest published version. It warms that version, creates `live`, adds permission, and exits. It does not update `$LATEST`. Normal mode then runs these steps:

1. Acquire the owned deploy lock and install its owner-checked exit trap before updating the function.
2. Run the existing function update and wait for completion.
3. Publish a version. If Lambda reports no qualifying change, select the highest published version.
4. Read the current `live` target and `RevisionId`, if the alias exists.
5. Allocate the selected version's pool and poll for at most ten minutes.
6. On allocation failure, delete the allocation only when the selected version is not the `live` target. Exit without alias changes.
7. If `live` already targets the selected version, run the smoke test and skip cutover and cleanup.
8. Otherwise, create `live`, or update it with the recorded `RevisionId`.
9. Add the alias-qualified API Gateway permission if absent.
10. Run the public gateway smoke test.
11. On smoke failure, restore the prior target with the revision returned by cutover. Delete the new allocation only after rollback succeeds.
12. Re-read `live`. Delete only the recorded previous allocation when `live` still targets the selected version.

Unprovisioned versions have no standing compute cost and remain available for rollback. A killed run can leave its lock for manual recovery.

### Service startup (`resolver-service`)

Make no service change. Do not restore `warmProver`. Do not generate a throwaway proof.

### Rollout (two phases, first deploy only)

1. Apply Terraform with `use_alias = false` to add deploy permissions.
2. Run the stage with `BOOTSTRAP_ALIAS=true`. It publishes and warms the current `$LATEST` state without changing it.
3. Apply Terraform with `use_alias = true`. The alias lookup prevents an early cutover.
4. Run the public gateway smoke test. On failure, apply Terraform with `use_alias = false`.
5. Run normal stages only after the alias integration passes smoke.

### Validation

- Force allocation failure. Verify INV-1 and confirm that the old version still serves.
- Force smoke failure. Verify INV-2 and confirm that the old pool remains ready.
- Race two stage runs. Verify that one fails at lock acquisition without changing `$LATEST`.
- Force an alias revision conflict. Verify that cutover exits without cleanup.
- In bootstrap mode, verify that the `$LATEST` revision and public behavior do not change.
- Send more concurrent requests than the pool size. Verify INV-4 and zero new 5xx responses.
- Inspect `live` before every allocation deletion. Verify INV-3.
- Measure cache-hit p50, p99, and concurrency on staging. Adjust the default before production rollout.

## Out of scope

Application Auto Scaling, burst-sized pools, exact active-plus-two capacity, proof warm-up, version pruning, and automatic interrupted-run recovery are out of scope.

## Appendix: production hardening

Add these controls only when operations require them:

- Reuse versions through a fingerprint when duplicate versions hinder operations.
- Publish pool size through SSM when environments need different values.
- Read the API integration before removing the legacy permission. Keep the permission for the MVP.
- Enforce overlap and traffic capacity when the pool materially reduces reserved concurrency.
- Sweep stale allocations when leaked pools occur. The MVP cleans only its previous allocation.
- Add spillover and allocation alarms when latency objectives require a page.
- Add a provisioned-only throwaway proof when measured cache misses justify its latency and cost.
