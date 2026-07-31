# Resolver gateway on Lambda — measured resolve latency (dev, 2026-07-31)

Supersedes the 2026-07-27 single-EC2 figures (~11.7 s proving, breaking point ~2 concurrent resolves), which
described the t3.2xlarge resolver that the elastic gateway replaces.

## What was measured

`oxide-resolver-gateway-dev` — container image on Lambda behind the HTTP API, reached directly at its API
Gateway endpoint. Dev's on-chain resolver record still points at CloudFront, so this measured the Lambda in
isolation without cutting dev over.

| | |
|---|---|
| Function | `oxide-resolver-gateway-dev`, 10240 MB, 30 s timeout, VPC-attached, reserved concurrency 10 |
| Image | `oxide-resolver-service:dev-ffc68ff1-1785510562` (`sha256:77cd49a2…`) |
| Prover threads | 6 (`OXIDE_RESOLVER_PROVER_THREADS`) |
| Store / limiter | RDS Postgres 16 `db.t4g.micro` via RDS Proxy; ElastiCache Valkey `cache.t4g.micro` |
| Edge | HTTP API `$default` stage, throttle rate 1 rps / burst 5 |
| Names | `loadtest-{0,1,2}.oxidedev.eth` |
| Client | single host, `ops:resolver-load-test`, `OXIDE_RESOLVER_RATE_REQUESTS_PER_HOUR` raised to 100000 for the window and restored afterwards |

Client-side numbers come from the harness (`*.jsonl`, one `RequestResult` per request, wall clock including TLS
and edge). Server-side numbers come from the function's own logs (`cloudwatch.jsonl`, one record per invocation:
the Lambda `REPORT` line joined to the gateway's `[reads … proof … total …]` line).

## Warm resolve

608 warm invocations.

| | client wall clock | Lambda `Duration` | proof | reads |
|---|---|---|---|---|
| p50 | 4666 ms | 4357 ms | 4208 ms | 135 ms |
| p90 | 4768 ms | 4666 ms | 4537 ms | 220 ms |
| p99 | 4907 ms | 5148 ms | 5008 ms | 299 ms |
| max | 4907 ms | 5568 ms | 5418 ms | 313 ms |

Proving is 97% of a resolve (4208 of 4357 ms at p50). The L1 reads are 3%, and the edge adds ~300 ms over the
Lambda's own duration.

## Cold start

14 cold invocations, forced by recycling every instance with a config update.

| | init | invocation `Duration` |
|---|---|---|
| p50 | 2504 ms | 5056 ms |
| min | 1833 ms | 4410 ms |
| max | 4262 ms | 13434 ms |

Init is ~2.5 s, so a cold resolve costs ~7.5 s end to end — the proof itself is unchanged by cold start (~4.7 s),
because bb work happens lazily on the first invoke rather than during init.

The 13434 ms outlier is the very first invocation of a newly-pushed image: its proof alone took 13284 ms against
~4700 ms for every later cold proof. Only the first request after an image change pays it.

## Concurrency

| concurrency | ok | 429 | admitted rps | p50 | p90 | p99 |
|---|---|---|---|---|---|---|
| 1 | 52 | 0 | 0.21 | 4666 ms | 4768 ms | 4907 ms |
| 5 | 261 | 61 | 1.07 | 4472 ms | 4904 ms | 8029 ms |
| 8 | 330 | 5424 | 1.35 | 4473 ms | 4719 ms | 5552 ms |

Per-request latency is flat across concurrency — every concurrent resolve lands on its own instance with its own
~6 vCPU, so proofs do not contend. There is no breaking point in the EC2 sense; throughput is bounded by the
edge throttle (rate 1 rps / burst 5), which shed 94% of offered load at c=8 as free 429s while the admitted
share resolved at the same p50 as a single sequential client.

## What this says about the knobs

- **`resolve_time_s = 5`** in the Terraform `check` block is accurate: measured 4.36 s (p50 Lambda duration),
  5.15 s at p99. The Little's-law constraint holds at the current defaults — `1 × 5 + 5 = 10 ≤ 10`.
- **30 s API Gateway ceiling**: ~6× headroom warm, ~4× cold. The `current_plan.md` escape hatch for a far higher
  resolve time is not needed, and the "init > 8 s ⇒ provisioned concurrency" trigger does not fire at 2.5 s.
- **Memory**: 730 MB used of 10240 MB allocated. The allocation buys vCPUs, not RAM; 93% of the memory billed
  per invocation-ms is unused, and billed duration is memory × time.

## Files

| file | contents |
|---|---|
| `baseline-c1.jsonl` | 240 s sequential run, 52 requests |
| `concurrency-c5.jsonl` | 240 s closed loop at concurrency 5 |
| `concurrency-c8.jsonl` | 240 s closed loop at concurrency 8 |
| `cloudwatch.jsonl` | 655 invocations: `REPORT` fields joined to the gateway's per-resolve timing line |

## Reproducing

```
yarn ops:resolver-load-test run --env dev --url <api-endpoint> \
  --names-list loadtest-0.oxidedev.eth,loadtest-1.oxidedev.eth,loadtest-2.oxidedev.eth \
  --concurrency 1 --duration 240 --out baseline-c1.jsonl
```

Raise `OXIDE_RESOLVER_RATE_REQUESTS_PER_HOUR` on the function first (the default 20/hr per (IP, name) otherwise
dominates), and restore the function's configuration afterwards by re-running the gateway stage script.
