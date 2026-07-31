# Resolver gateway on Lambda — measured resolve latency (dev, 2026-07-31)

Supersedes the single-EC2 figures (~11.7 s proving, breaking point ~2 concurrent resolves), which described the
t3.2xlarge resolver that the elastic gateway replaces.

## What was measured

`oxide-resolver-gateway-dev` — container image on Lambda behind the HTTP API, reached directly at its API
Gateway endpoint. Dev's on-chain resolver record still points at CloudFront, so this measured the Lambda in
isolation without cutting dev over.

| | |
|---|---|
| Function | `oxide-resolver-gateway-dev`, 10240 MB, 30 s timeout, VPC-attached, reserved concurrency 10 |
| Image | `oxide-resolver-service:dev-ee4e6cb3` |
| Prover threads | 6 (`OXIDE_RESOLVER_PROVER_THREADS`) |
| Store / limiter | RDS Postgres 16 `db.t4g.micro` via RDS Proxy; ElastiCache Valkey `cache.t4g.micro` |
| Edge | HTTP API `$default` stage, throttle rate 1 rps / burst 5 |
| Names | `loadtest-{0,1,2}.oxidedev.eth` |
| Client | single host, `ops:resolver-load-test`, `OXIDE_RESOLVER_RATE_REQUESTS_PER_HOUR` raised to 100000 for the window and restored afterwards |

Client-side numbers come from the harness (`*.jsonl`, one `RequestResult` per request, wall clock including TLS
and edge). Server-side numbers come from the function's own logs (`cloudwatch.jsonl`, one record per invocation:
the Lambda `REPORT` line joined to the gateway's `[reads … proof … total …]` line).

## Warm resolve

543 warm invocations.

| | client wall clock | Lambda `Duration` | proof | reads |
|---|---|---|---|---|
| p50 | 4337 ms | 4192 ms | 4105 ms | 127 ms |
| p90 | 4458 ms | 4467 ms | 4314 ms | 217 ms |
| p99 | 4620 ms | 4877 ms | 4760 ms | 299 ms |

Proving is 98% of a resolve (4105 of 4192 ms at p50). The L1 reads are 3%, and the edge adds ~150 ms over the
Lambda's own duration.

## Cold start

12 cold invocations, forced by recycling every instance with a config update.

| | init | invocation `Duration` |
|---|---|---|
| p50 | 2453 ms | 5062 ms |
| min | 1700 ms | 4593 ms |
| max | 3119 ms | 5224 ms |

Init is ~2.5 s, so a cold resolve costs ~7.6 s end to end. The proof itself is barely affected by cold start
(~4.8 s vs 4.1 s warm), because bb work happens lazily on the first invoke rather than during init.

Separately, the very first invocation of a newly-pushed image pays a one-off penalty: its proof alone took
13392 ms against ~4100 ms steady-state. Only the first request after an image change sees it.

## Concurrency

| concurrency | ok | 429 | admitted rps | p50 | p90 | p99 |
|---|---|---|---|---|---|---|
| 1 | 56 | 0 | 0.23 | 4337 ms | 4458 ms | 4620 ms |
| 5 | 263 | 753 | 1.08 | 4317 ms | 4602 ms | 8325 ms |
| 8 | 262 | 9745 | 1.07 | 4339 ms | 4580 ms | 8006 ms |

Per-request latency is flat across concurrency — every concurrent resolve lands on its own instance with its own
~6 vCPU, so proofs do not contend. There is no breaking point in the EC2 sense; throughput is bounded by the
edge throttle (rate 1 rps / burst 5), which shed 97% of offered load at c=8 as free 429s while the admitted
share resolved at the same p50 as a single sequential client. The p99 of ~8 s under concurrency is the fleet
scaling out: a request that lands on a fresh instance pays the ~2.5 s init on top of its proof.

## What this says about the knobs

- **`resolve_time_s = 5`** in the Terraform `check` block is accurate, with margin: measured 4.19 s (p50 Lambda
  duration), 4.88 s at p99. The Little's-law constraint holds at the current defaults — `1 × 5 + 5 = 10 ≤ 10`.
- **30 s API Gateway ceiling**: ~7× headroom warm, ~6× cold. The `current_plan.md` escape hatch for a far higher
  resolve time is not needed, and the "init > 8 s ⇒ provisioned concurrency" trigger does not fire at 2.5 s.
- **Memory**: 735 MB used of 10240 MB allocated. The allocation buys vCPUs, not RAM; 93% of the memory billed
  per invocation-ms is unused, and billed duration is memory × time.

## Files

| file | contents |
|---|---|
| `baseline-c1.jsonl` | 240 s sequential run, 56 requests |
| `concurrency-c5.jsonl` | 240 s closed loop at concurrency 5 |
| `concurrency-c8.jsonl` | 240 s closed loop at concurrency 8 |
| `cloudwatch.jsonl` | 594 invocations: `REPORT` fields joined to the gateway's per-resolve timing line |

## Reproducing

```
yarn ops:resolver-load-test run --env dev --url <api-endpoint> \
  --names-list loadtest-0.oxidedev.eth,loadtest-1.oxidedev.eth,loadtest-2.oxidedev.eth \
  --concurrency 1 --duration 240 --out baseline-c1.jsonl
```

Raise `OXIDE_RESOLVER_RATE_REQUESTS_PER_HOUR` on the function first (the default 20/hr per (IP, name) otherwise
dominates), and restore the function's configuration afterwards by re-running the gateway stage script.
