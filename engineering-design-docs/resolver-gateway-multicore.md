# Resolver gateway multi-core proving

## Problem

The gateway Lambda runs at 3008 MB (~1.7 vCPU) with 2 prover threads. Proving dominates the warm resolve (~6.1 s on staging). Local benchmarks show proving scales with cores: median 3.86 s at 2 cores/2 threads vs 2.26 s at 6 cores/6 threads. Threads above cores measure slower.

## Goal

Give the prover 6 vCPUs. Expected warm resolve: ~4–4.5 s. No protocol or code change.

## Design

Lambda allocates vCPU in proportion to memory: 10240 MB (the maximum) gives 6 vCPUs. Set memory to 10240 MB and prover threads to 6 (threads = vCPU, never above). Update the infra latency constants to measured values so the throttle/concurrency check reflects reality.

## Implementation

1. **Quota (manual precondition).** New AWS accounts cap Lambda memory at 3008 MB. Request a Service Quotas increase in each account before rollout; configuration updates fail above the cap until it lands.
2. **Stage script defaults** (`deploy/resolver-gateway-stage.sh`): change `MEMORY_SIZE_MB` default 3008 → 10240 and `PROVER_THREADS` default 2 → 6. Update the header comments: the memory line documents 6 vCPU and notes the quota precondition; the threads line keeps the rule "one per vCPU at the configured memory". Keep both as env overrides so an account that still waits on the quota can deploy with `MEMORY_SIZE_MB=3008 PROVER_THREADS=2`.
3. **Infra constants** (`infra/bootstrap/main.tf`): after measuring on dev, set `resolve_time_typical_s` from warm p50 (expected ~4 at 6 vCPU) and `resolve_time_worst_s` from COLD-scale p99, not warm p99 — a burst scales out cold environments and the throttle check bounds all admitted traffic. At an expected ~8 s cold and rate 2, `2×8+50 = 66 > 60`: raise `resolver_gateway_reserved_concurrency` to ≥ 66 (e.g. 70) in the same change, or lower the throttle rate. Recalculate the provisioned-concurrency design's N from the new warm latency when that design lands.
4. **Rollout.** Deploy to dev with explicit env overrides first; measure ≥10 warm resolves and one cold via the public gateway URL. If warm p50 ≤ 4.5 s, promote the new defaults and re-run the stage on staging. The change is reverted by redeploying with the old values; no state migrates.
5. **Cost.** Per-ms price rises 3.4×; proving time falls ~35%, so warm compute cost per resolve roughly doubles. Idle cost is unchanged (on-demand). Provisioned-concurrency fixed cost, if adopted, scales with memory; that trade-off is decided there, not here.

## Validation

- Local: `taskset -c 0-5 node yarn-project/resolver-proof/scripts/bench.mjs --artifact noir-projects/resolver_circuit/target/resolver_circuit.json --threads 6 --iters 5` before/after any related change.
- Dev: warm p50 ≤ 4.5 s over 10 resolves; `OXIDE_RESOLVER_PROVER_THREADS` visible as 6 in the function configuration; no memory-limit errors in logs.

## Out of scope

Provisioned concurrency; boot-time initialization; circuit changes.
