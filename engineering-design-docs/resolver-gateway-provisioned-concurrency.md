# Resolver gateway provisioned concurrency

## Problem

The resolver gateway is an on-demand Lambda. A resolve on a new environment pays container pull, secret reads, connection setup, and first-proof initialization. Measured on staging: warm ~6s, cold ~10s (up to ~25s after long idle) against a 30 s API timeout. Users can see failures when the fleet scales from idle.

## Goal

Serve almost all resolves from pre-initialized environments. Remove the cold tail. Do not change the resolve protocol.

## Design

1. **Versioned deploys.** The stage script publishes a Lambda version after each code or configuration update. A stable alias (`live`) points at the served version. Provisioned concurrency requires a version or alias; `$LATEST` does not qualify.
2. **Alias-qualified invocation.** The API Gateway integration and the invoke permission target the alias ARN, not the unqualified function.
3. **Pool-first cutover.** The stage allocates provisioned concurrency on the NEW version, waits for `READY`, and only then repoints `live`. Traffic never shifts to an unwarmed version. The previous version and its pool stay in place until after cutover, then the stage removes the old allocation.
4. **Sizing.** New tfvar `resolver_gateway_provisioned_concurrency`, default 14. Little's law at the admitted throttle (2 req/s × ~6.1 s measured warm resolve) needs ≥13 concurrent; 14 adds headroom. A validation asserts `provisioned_concurrency <= reserved_concurrency`, and the existing throttle check's `resolve_time_*` inputs are corrected to measured values.
5. **Init-phase warm-up.** At boot, before the readiness check passes: fetch secrets in parallel, open store and rate-limiter connections, and initialize the prover singleton and CRS. Environments where `AWS_LAMBDA_INITIALIZATION_TYPE` equals `provisioned-concurrency` also run one throwaway proof; any other or missing value skips it, so an on-demand spillover request does not wait behind a dummy proof. The throwaway proof is side-effect free: fixed synthetic inputs, no nonce allocation, no store write, no telemetry resolve record.
6. **Resumable deploys.** The stage remains idempotent: it identifies an already-published version for the current image digest and reuses it, bounds the `READY` wait, and leaves `live` untouched on any failure, so a rerun resumes and a failed run never degrades serving capacity.

## Cost

N=14 at 3008 MB ≈ 460 USD/month; at 10240 MB ≈ 1,550 USD/month (us-east-1 provisioned-concurrency rate, before invocation costs). Spend cap stays the reserved concurrency.

## Implementation

### Infrastructure (Terraform)

- `infra/bootstrap/variables.tf`: add `resolver_gateway_provisioned_concurrency` (number, default 14) with validations `>= 1` and `<= resolver_gateway_reserved_concurrency`. Correct `resolve_time_typical_s`/`resolve_time_worst_s` in `main.tf` to measured staging values so the Little's-law check block reflects reality; the check must also hold against `reserved - provisioned` spillover capacity.
- Publish the value to SSM under `/oxide/<env>/shared/resolver-gateway/provisioned-concurrency`, following the reserved-concurrency pattern: Terraform publishes, the stage script applies.
- `infra/modules/resolver-gateway/main.tf`: change the API Gateway integration URI and the `lambda:InvokeFunction` permission to the alias ARN (`arn:...:function:oxide-resolver-gateway-<env>:live`, constructed like the function ARN today). Gate with a `use_alias` variable defaulting to `false` for the migration (see Rollout).
- `infra/modules/deploy-role/main.tf`: extend the resolver-gateway statement with `lambda:PublishVersion`, `lambda:CreateAlias`, `lambda:UpdateAlias`, `lambda:GetAlias`, `lambda:ListVersionsByFunction`, `lambda:PutProvisionedConcurrencyConfig`, `lambda:GetProvisionedConcurrencyConfig`, `lambda:DeleteProvisionedConcurrencyConfig`, scoped to `oxide-resolver-gateway-*` as today.
- CloudWatch: alarm on `ProvisionedConcurrencySpilloverInvocations > 0` (5-minute sum) on the alias, wired to the existing alarms topic.

### Stage script (`deploy/resolver-gateway-stage.sh`)

Ordered steps after the existing image push and `update-function-code`/`update-function-configuration` (which continue to target `$LATEST`):

1. Wait for the function update to finalize (`aws lambda wait function-updated`).
2. **Resolve or publish the version.** List versions; if one exists whose `CodeSha256` and configuration match the just-updated `$LATEST`, reuse it (rerun/resume case). Otherwise `publish-version`; record the version number.
3. **Warm the new version.** `put-provisioned-concurrency-config` on that version with the SSM value. Poll `get-provisioned-concurrency-config` until `READY`, bounded at 10 minutes; on `FAILED` or timeout, delete the allocation, report, and exit non-zero. `live` still points at the old version, so serving is unaffected.
4. **Cut over.** `update-alias` (or `create-alias` on first run) to the new version — a single atomic call; requests shift to the warmed pool.
5. **Smoke.** Run the existing `/health` smoke against the API endpoint (now alias-backed).
6. **Clean up.** Delete provisioned-concurrency configs on all other versions; optionally prune versions older than the previous one (keep exactly one rollback target).
7. Reserved concurrency continues to be set on the function as today (it is function-wide and caps provisioned + spillover).

Rollback: `update-alias` back to the recorded previous version, whose pool is retained until step 6 succeeded; document the one-liner in the header.

### Service startup (`resolver-service`)

- `main.ts`: fetch the three secrets with `Promise.all` instead of the serial loop.
- `gateway_runner.ts`: after store/rate-limiter/RPC client construction, await a new `warmProver(config)` in `resolver-proof`: `Barretenberg.initSingleton({ threads: config.proverThreads })` plus CRS touch. When `process.env.AWS_LAMBDA_INITIALIZATION_TYPE === 'provisioned-concurrency'`, additionally run `generateResolutionProof` on fixed synthetic inputs (constant keys and day/nonce from the existing test fixture; result discarded). Bound the whole warm-up at 60 s; on failure or timeout, log and exit non-zero so the environment is recycled rather than serving unwarmed — the HTTP listener must not start until warm-up succeeds, which keeps `/health` failing and the Lambda Web Adapter unready.
- No handler-path changes; the singleton created at boot is the one `generateResolutionProof` reuses per request (first-caller thread settings win, so boot passes the configured thread count).

### Rollout (two phases, first deploy only)

1. Phase 1: apply Terraform with `use_alias = false` (publishes SSM, extends deploy role); run the stage script once — it publishes a version, warms it, and creates `live`.
2. Phase 2: apply Terraform with `use_alias = true`, switching the integration and permission to the now-existing alias.
Order is enforced by the flag; running phase 2 first fails fast in `plan` review, not in traffic.

### Validation

- Staging burst test: 20 concurrent resolves; require p99 ≤ 1.5 × warm p50 and zero 5xx.
- Deploy drill: rerun the stage mid-flight after a forced failure in step 3; confirm resume reuses the version and `live` never moved.
- Alarm test: temporarily set N=1, drive 3 concurrent resolves, confirm the spillover alarm fires.

## Out of scope

Auto-scaling N; proof precomputation.
