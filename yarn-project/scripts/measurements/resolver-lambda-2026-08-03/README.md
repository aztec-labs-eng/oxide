# Resolver gateway on Lambda — measured resolve latency (dev, 2026-08-03)

Supersedes the single-EC2 figures (~11.7 s proving, breaking point ~2 concurrent resolves), which described the
t3.2xlarge resolver that the elastic gateway replaces.

## What was measured

`oxide-resolver-gateway-dev` — container image on Lambda behind the HTTP API, reached directly at its API
Gateway endpoint. Dev's on-chain resolver record still points at CloudFront, so this measured the Lambda in
isolation without cutting dev over.

| | |
|---|---|
| Function | `oxide-resolver-gateway-dev`, 10240 MB, 30 s timeout, VPC-attached, reserved concurrency 10 |
| Image | `oxide-resolver-service:dev-790c604a` |
| Witness solver | native `acvm`, baked into the image |
| Prover threads | 6 (`OXIDE_RESOLVER_PROVER_THREADS`) |
| Store / limiter | RDS Postgres 16 `db.t4g.micro` via RDS Proxy; ElastiCache Valkey `cache.t4g.micro` |
| Edge | HTTP API `$default` stage, throttle rate 1 rps / burst 5 |
| Names | `loadtest-{0,1,2}.oxidedev.eth` |
| Client | single host, `ops:resolver-load-test`, `OXIDE_RESOLVER_RATE_REQUESTS_PER_HOUR` raised to 100000 for the window and restored afterwards |

Client-side numbers come from the harness (`*.jsonl`, one `RequestResult` per request, wall clock including TLS
and edge). Server-side numbers come from the function's own logs, kept as two independent streams:
`lambda-reports.jsonl` (one record per invocation) and `gateway-resolves.jsonl` (the gateway's own
`[reads … proof … total …]` line). They are deliberately not joined per invocation — Lambda interleaves an
application's stdout across concurrent invocations, so bracketing app lines by `START`/`REPORT` mis-attributes
them. Each stream is summarized as its own distribution over the same window.

## Warm resolve

684 warm invocations, 685 resolves, at 10240 MB.

| | client wall clock | Lambda `Duration` | proof | reads |
|---|---|---|---|---|
| p50 | 3335 ms | 3149 ms | 3029 ms | 101 ms |
| p90 | 3644 ms | 3322 ms | 3191 ms | 215 ms |
| p99 | 3967 ms | 3659 ms | 3534 ms | 302 ms |

Proving is 96% of a resolve. The L1 reads are 3%, and the edge adds ~190 ms over the Lambda's own duration.

## Cold start

Cold invocations forced by recycling every instance with a config update.

| | init | invocation `Duration` |
|---|---|---|
| p50 | 2411 ms | 3556 ms |
| max | 2913 ms | 3588 ms |

Init is ~2.4 s, so a cold resolve costs ~6 s end to end. Container-image functions bill init, making a cold
resolve ~1.8x the price of a warm one ($0.99 vs $0.56 per 1000).

Separately, the very first invocation of a newly-pushed image pays a one-off penalty — 14.4 s here against
~3.3 s steady state. Only the first request after an image change sees it.

## Concurrency

| concurrency | ok | 429 | admitted rps | p50 | p90 | p99 |
|---|---|---|---|---|---|---|
| 1 | 72 | 0 | 0.30 | 3335 ms | 3644 ms | 3967 ms |
| 5 | 318 | 1966 | 1.32 | 3225 ms | 3351 ms | 6748 ms |
| 8 | 248 | 13731 | 1.03 | 3272 ms | 3438 ms | 4136 ms |

Per-request latency is flat across concurrency — every concurrent resolve lands on its own instance with its own
~6 vCPU, so proofs do not contend. There is no breaking point in the EC2 sense; throughput is bounded by the
edge throttle (rate 1 rps / burst 5), which shed 98% of offered load at c=8 as free 429s while the admitted
share resolved at the same p50 as a single sequential client. The p99 of ~6.7 s at c=5 is the fleet scaling
out: a request that lands on a fresh instance pays the ~2.4 s init on top of its proof.

## Memory sweep

Memory buys vCPUs (1 per 1769 MB) and cost is memory × billed duration. One sequential run per setting, with a
thread per vCPU.

| memory | threads | vCPU | billed | proof | GB-s | $/1k | vs 10240 |
|---|---|---|---|---|---|---|---|
| 10240 | 6 | 5.79 | 3333 ms | 3164 ms | 33.3 | $0.556 | — |
| 8846 | 5 | 5.00 | 3434 ms | 3309 ms | 29.7 | $0.494 | −11.2% |
| 7076 | 4 | 4.00 | 3459 ms | 3377 ms | 23.9 | $0.398 | −28.4% |
| 5307 | 3 | 3.00 | 4013 ms | 3888 ms | 20.8 | $0.347 | −37.6% |
| 3538 | 2 | 2.00 | 4790 ms | 4674 ms | 16.5 | $0.276 | −50.4% |
| 1769 | 1 | 1.00 | 7335 ms | 7212 ms | 12.7 | $0.211 | −62.1% |

Cost falls monotonically across the whole range, because latency rises slower than the allocation falls: a sixth
of the vCPUs costs 2.2x the time for a sixth of the memory. The cheapest setting is therefore always the slowest
one that still fits the latency budget, and the budget — not cost — is what picks a rung.

With the current knobs (throttle 1 rps, burst 5, reserved concurrency 10) Little's law allows 5 s per resolve.
Everything down to 2 vCPU fits, though 2 vCPU only just does (p99 5005 ms). 1 vCPU at 7.3 s does not: it needs
`resolve_time_s = 8`, which the current rate and burst then violate (1 × 8 + 5 > 10), so it costs either a lower
throttle or a higher concurrency cap.

Peak RSS never exceeds 734 MB at any setting, and falls with the thread count (627 MB at 1 vCPU) as bb allocates
less per-thread scratch. RAM never binds anywhere in the range — not even at 1769 MB, where 627 MB is 35% of the
allocation. Memory here buys vCPUs, not RAM.

## What this says about the knobs

- **`resolve_time_s = 5`** in the Terraform `check` block holds at the deployed setting with room to spare:
  measured 3.15 s p50 Lambda duration, 3.66 s p99. It bounds how far the memory setting can be cut for cost —
  3 vCPU is the cheapest rung that clears it comfortably.
- **30 s API Gateway ceiling**: ~9x headroom warm, ~5x cold, and still ~4x at the 1 vCPU extreme. The
  "init > 8 s ⇒ provisioned concurrency" trigger does not fire at 2.4 s.
- **Memory**: 713 MB used of 10240 MB allocated, and 627 MB of 1769 MB at 1 vCPU. RAM never binds anywhere in
  the range, so the memory setting is purely a vCPU and cost dial.

## Files

| file | contents |
|---|---|
| `baseline-c1.jsonl` | 240 s sequential run, 72 requests |
| `concurrency-c5.jsonl` | 240 s closed loop at concurrency 5 |
| `concurrency-c8.jsonl` | 240 s closed loop at concurrency 8 |
| `sweep-<mem>-t<threads>.jsonl` | sequential run per memory setting, 6 vCPU down to 1 |
| `lambda-reports.jsonl` | 865 invocations, one record per Lambda `REPORT` line |
| `gateway-resolves.jsonl` | 852 resolves, one record per gateway timing line |

## Reproducing

```
yarn ops:resolver-load-test run --env dev --url <api-endpoint> \
  --names-list loadtest-0.oxidedev.eth,loadtest-1.oxidedev.eth,loadtest-2.oxidedev.eth \
  --concurrency 1 --duration 240 --out baseline-c1.jsonl
```

Raise `OXIDE_RESOLVER_RATE_REQUESTS_PER_HOUR` on the function first (the default 20/hr per (IP, name) otherwise
dominates), and restore the function's configuration afterwards by re-running the gateway stage script.
