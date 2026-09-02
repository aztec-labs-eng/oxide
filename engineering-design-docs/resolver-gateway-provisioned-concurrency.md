# Resolver gateway provisioned concurrency

## Problem

The resolver gateway is an on-demand Lambda. A resolve on a new environment pays container pull, secret reads, connection setup, and first-proof initialization. Measured on staging: warm ~6s, cold ~10s (up to ~25s after long idle) against a 30 s API timeout. Users can see failures when the fleet scales from idle.

## Goal

Serve almost all resolves from pre-initialized environments. Remove the cold tail. Do not change the resolve protocol.

## Design

1. **Versioned deploys.** The stage script publishes a Lambda version after each code or configuration update. A stable alias (`live`) points at the served version. Provisioned concurrency requires a version or alias; `$LATEST` does not qualify.
2. **Alias-qualified invocation.** The API Gateway integration targets the alias ARN. The invoke permission stays stage-owned: the stage adds an alias-qualified permission and removes the old unqualified statement only after cutover succeeds. Exactly one owner (the stage) manages permissions; Terraform only switches the integration URI.
3. **Pool-first cutover.** The stage allocates provisioned concurrency on the NEW version, waits for `READY`, and only then repoints `live`. Traffic never shifts to an unwarmed version. The previous version keeps its pool until the post-cutover smoke passes.
4. **Capacity invariants** (validated in Terraform):
   - `ceil(rate × resolve_time_worst_s) + burst + provisioned <= reserved` — the binding constraint: during a pool-first deploy the idle NEW pool holds `N` slots, so admitted traffic must fit in `reserved - N`. This implies `2 × provisioned <= reserved` at every realistic sizing and makes ordinary deploys throttle-free.
   - Defaults: `resolver_gateway_reserved_concurrency = 80` (supersedes the multicore change's 70: `16 + 50 + 14 = 80`). **Rollout prerequisite:** the multicore design's dev/staging measurement of cold-scale worst latency at 6 vCPU must land first; the 8 s input (and so the 80) is confirmed or recomputed from that measurement before this design deploys.
   - Burst spillover above the pool runs cold by design; the accepted budget is `burst - provisioned` cold starts per burst when the pool is idle, less `ceil(rate × warm p50)` under steady load. Sizing for bursts is explicitly rejected on cost.
   - Derive N as `ceil(rate × measured warm p50) + 2`; default 14, recompute after the 6 vCPU change lands (~11 expected at ~4.5 s, pending staging measurement).
5. **Init-phase warm-up.** At boot, before readiness: parallel secret fetch, store and rate-limiter connections, prover singleton (the boot-init design). Environments where `AWS_LAMBDA_INITIALIZATION_TYPE` equals `provisioned-concurrency` also run one throwaway proof; any other or missing value skips it. The throwaway proof uses fixed synthetic inputs: no nonce allocation, no store write, no telemetry resolve record. Store schema migrations at startup remain; they are idempotent and run identically today.
6. **Deployment safety.** Deploys are serialized by an owned lock, not by assumption: an S3 conditional put (`If-None-Match: *`) of a lock object holding the run id and timestamp. There is NO automatic steal — time-based takeover without fencing would let a stale owner destroy the winner's state. A lock left by a crashed run is removed manually after the operator confirms the run is dead (break-glass documented in the script header); release deletes the object only after re-reading it and matching the run id. The lock spans every `$LATEST` mutation and every destructive operation (function updates, provisioning, alias moves, rollback, allocation deletion, permission changes); only the image build and push run outside it. The alias `RevisionId` compare-and-swap on cutover AND on rollback (using the revision each read observed) is defense in depth. Cleanup re-reads `live` under the lock and never deletes the allocation of the version `live` points at. Post-cutover failures roll the alias back automatically.

## Cost

N=14 at 3008 MB ≈ 460 USD/month fixed; at 10240 MB ≈ 1,550 USD/month (us-east-1 provisioned-concurrency rate, before invocation costs). N=11 at 10240 MB ≈ 1,220 USD/month. Spend cap stays the reserved concurrency.

## Implementation

### Infrastructure (Terraform)

- `infra/bootstrap/variables.tf`: add `resolver_gateway_provisioned_concurrency` (number, default 14, validation `>= 1`); raise the `resolver_gateway_reserved_concurrency` default to 80. A `check` block in `main.tf` asserts the binding constraint `ceil(rate × resolve_time_worst_s) + burst + provisioned <= reserved` (cross-variable, so it lives beside the existing throttle check, which it strengthens).
- Publish the value to SSM under `/oxide/<env>/shared/resolver-gateway/provisioned-concurrency`, following the reserved-concurrency pattern.
- **SSM-to-stage data path**: `yarn-project/deploy-lib/src/deployment_env_state.ts` gains a reader for the new parameter next to the reserved-concurrency reader; `yarn-project/scripts/src/lib/stage_resolver_gateway.ts` passes it to the stage script as `PROVISIONED_CONCURRENCY`.
- `infra/modules/resolver-gateway/main.tf`: a `use_alias` variable switches the integration URI to the alias ARN. Because API Gateway does not validate the target, the module adds a `data "aws_lambda_alias"` lookup with a precondition when `use_alias = true`, so an apply before the alias exists fails in plan/apply, not in traffic. Terraform NEVER creates or manages invoke permissions, in either mode — today's unqualified statement and the new alias-qualified one are both stage-owned.
- **Integration-state read for the cleanup gate**: the resolver-gateway module already creates the integration, so it publishes the integration id to SSM (`/oxide/<env>/shared/resolver-gateway/integration-id`) beside the existing outputs; the stage receives it as `API_INTEGRATION_ID` (via `deployment_env_state.ts`/`stage_resolver_gateway.ts`, like the other parameters) and reads the current integration URI with `apigatewayv2 get-integration --api-id <from API_EXECUTION_ARN> --integration-id $API_INTEGRATION_ID`; deploy-role adds the matching read-only `apigateway:GET` permission. The legacy-permission removal in step 7 keys off that URI targeting the alias.
- CloudWatch: alarm on `ProvisionedConcurrencySpilloverInvocations > 0` (5-minute sum) on the alias, wired to the existing alarms topic.
- Deploy-role additions, scoped to `oxide-resolver-gateway-*`: `lambda:PublishVersion`, `lambda:CreateAlias`, `lambda:UpdateAlias`, `lambda:GetAlias`, `lambda:ListVersionsByFunction`, `lambda:PutProvisionedConcurrencyConfig`, `lambda:GetProvisionedConcurrencyConfig`, `lambda:DeleteProvisionedConcurrencyConfig`. No version pruning and therefore no `lambda:DeleteFunction`: unprovisioned versions cost nothing; keep them.

### Stage script (`deploy/resolver-gateway-stage.sh`)

Ordered steps. The lock is acquired BEFORE the existing `update-function-code`/`update-function-configuration` calls (image build and push stay outside the lock):

0. **Acquire the deploy lock** (design item 6) before any `$LATEST` mutation; every later step runs under it.
1. `aws lambda wait function-updated`.
2. **Resolve or publish the version.** List versions; reuse one whose published configuration matches `$LATEST` on EVERY field the stage manages: `CodeSha256`, environment variables, memory, timeout, execution role ARN, KMS key ARN, and VPC config (subnet ids and security-group ids compared as sorted sets). Any mismatch publishes a new version. Record the number.
3. **Warm the new version.** `put-provisioned-concurrency-config`; poll until `READY`, bounded at 10 minutes. On `FAILED` or timeout: delete the new allocation, exit non-zero. `live` is untouched; serving is unaffected.
4. **Cut over.** Read `live` and its `RevisionId`; `update-alias --revision-id <rev>` to the new version (`create-alias` on first run). A CAS conflict should be impossible under the lock; if it occurs (stolen lock), exit non-zero WITHOUT deleting anything — the allocation may now belong to the serving version, and cleanup is the next successful run's job.
5. **Permission.** Add the alias-qualified invoke permission if absent (statement id `apigateway-invoke-live`).
6. **Smoke.** Run the `/health` smoke against the API endpoint. **On failure: automatically roll `live` back to the recorded previous version (its pool is still allocated), delete the new allocation, and exit non-zero.** The old pool is deleted only after smoke passes.
7. **Clean up.** Re-read `live` under the lock. Delete provisioned-concurrency allocations on every version EXCEPT the one `live` points at. Remove the legacy unqualified permission statement only when the API integration already targets the alias (rollout item 3). Release the lock.
8. Reserved concurrency continues to be set on the function (function-wide; caps provisioned + spillover).

Idempotency: every step is a no-op or a safe retry when its outcome already holds; a rerun after any failure resumes at the incomplete step. Rollback after step 7 (old pool gone) is pool-first in reverse: warm the old version, then move the alias.

### Service startup (`resolver-service`)

Builds on the boot-init design (parallel secrets, `warmProver`, fail-closed readiness). Addition: when `process.env.AWS_LAMBDA_INITIALIZATION_TYPE === 'provisioned-concurrency'`, run `generateResolutionProof` on fixed synthetic inputs (constant keys and day/nonce from the existing test fixture; result discarded) inside the same 20 s warm-up bound. Any other or missing value skips the proof. Failure handling is the boot-init design's: exit non-zero, listener never opens.

### Rollout (two phases, first deploy only)

1. Phase 1: apply Terraform with `use_alias = false` (publishes SSM, extends deploy role); run the stage once — it publishes, warms, creates `live`, and adds the alias-qualified permission. The legacy unqualified permission stays.
2. Phase 2: apply Terraform with `use_alias = true`. The alias data-source precondition fails the apply if phase 1 has not run. Immediately after the apply, run the `/health` smoke against the API endpoint — the first request that actually exercises integration + permission + pool together. On failure, roll back by re-applying with `use_alias = false` (the unqualified integration and its permission are still intact) and investigate.
3. Only after the phase-2 smoke passes does the next stage run remove the legacy unqualified permission (its cleanup step skips that removal while the integration still targets the unqualified function).

### Validation

- Staging burst test: 20 concurrent resolves; expect ≤ `20 - N` cold responses, warm p99 ≤ 1.5 × warm p50 across the pool-served subset, zero 5xx.
- Deploy drill: force a failure in step 3 and rerun — the version is reused and `live` never moved. Force a smoke failure — `live` rolls back automatically and the old pool still serves.
- Concurrency drill: run two stages concurrently — one holds the lock and completes; the other exits at acquisition without altering any state.
- Alarm test: set N=1 temporarily, drive 3 concurrent resolves, confirm the spillover alarm fires.

## Out of scope

Auto-scaling N; proof precomputation.
