# Resolver proof cache (interim)

Status: proposal, revised after external review. Interim measure for launch. A cryptographic fix replaces it later, so keep code changes small.

## Problem

Each CCIP resolve proves the resolver circuit inline (~4 s on Lambda). Users wait for every resolve.

## Deployment

```mermaid
flowchart LR
  client[Wallet] --> cf[CloudFront] --> apigw[API Gateway] --> gw[Gateway Lambda]
  gw --> pg[(Resolver Postgres)]
  gw --> redis[(Redis limiter)]
  gw --> l1[L1 RPC]
  watcher[Watcher host] --> pg
  watcher --> l1
  subgraph new[New]
    sqs[[SQS proof jobs]] --> prover[Prover Lambda<br/>same image]
  end
  gw -. refill on pop .-> sqs
  watcher -. registration, sweep .-> sqs
  prover --> pg
  prover --> l1
```

## Design

- **Store**: a `cached_proofs` table in the existing resolver Postgres. Not DynamoDB or Redis: Postgres is already shared by the gateway and watcher and gives an atomic conditional pop, and DynamoDB adds infra and an SDK for no needed capability.
- **Slots**: each user holds one unserved row for the current day and one for the next day. Proofs are valid for one UTC day, so a next-day row made today is valid all of tomorrow and becomes the current-day row at midnight. Nothing is rebuilt.
- **Dormant rows**: a cached row carries the full resolution record and the encoded response, but is not a watcher record yet. The pop transaction deletes the row, inserts the resolution, and returns the response, so a served SIPA is always watched and unserved rows never enter the deposit scan.
- **Jobs**: a job names one user. The prover reads the registry, skips users whose operator key is not ours, computes the context hash, and for each short slot claims it with a unique insert, proves for that explicit day, then fills the row. The claim makes duplicate deliveries and overlapping triggers safe.
- **Triggers**: the watcher posts a job when it sees a `NameClaimed` log. The gateway posts a job after each pop. A daily sweep in the watcher pages over known users and posts one job each, spread over the day so there is no midnight burst. Pops keep active users warm; the sweep catches idle users, failed jobs, and gaps.
- **Prover**: a second Lambda from the gateway image, fed by SQS, with a hard concurrency cap. Not the watcher host: it has a liveness gate and cannot prove 20k users a day.
- **`context_hash`**: hash of every registry value the proof and SIPA depend on: user public key, L2 address, rollup version, resolver public key, Oxide portal, deposit fee store.
- **Serve**: the gateway reads the registry as today, then atomically pops one row that matches `(user, day, context_hash)`. Hit: return it. Miss or stale context: prove inline as today. The per-(IP, name) limiter is unchanged.
- **Expiry**: `pruneExpired` also drops cache rows outside the retention window. Their nonces were consumed, which is the only trace they leave.
- **Observability**: resolve outcomes gain cache hit and miss, and a queue-age alarm flags a stalled prover.

## Cost

One proof per user per day plus one refill per served proof, on capped Lambda concurrency. The user set is bounded: registration needs a domain-owner signature, and the prover only serves users assigned to this operator. Misses fall back to inline proving, so attack exposure is the same as today.

|                              | proofs per day | Lambda spend per day |
| ---------------------------- | -------------- | -------------------- |
| 20k users, no traffic        | 20k            | about 6 USD          |
| concurrency 8 saturated 24 h | 113k           | about 34 USD         |

## Implementation

Estimate: about 500 lines of TypeScript plus tests, one small Terraform change, and one deploy-script change.

### Infra

- **Queue**: Terraform in `infra/modules/resolver-gateway` adds SQS standard queue `oxide-resolver-proof-jobs` with a dead-letter queue after three receives and a visibility timeout of 360 s (six times the prover timeout, per AWS guidance). A message is `{ userAddress }`. Standard rather than FIFO: slot claims make duplicates harmless.
- **IAM**: the existing gateway execution role gains `sqs:SendMessage`, `ReceiveMessage`, `DeleteMessage`, and `GetQueueAttributes` on the queue. The watcher host role gains `sqs:SendMessage`. Both Lambdas share the execution role, security group, and secrets.
- **Prover Lambda**: functions are deploy-owned, not Terraform-owned, so `deploy/resolver-gateway-stage.sh` is invoked a second time with the prover function name the Terraform module outputs, `OXIDE_RESOLVER_MODE=prover`, timeout 60 s, 3,008 MB, two proving threads, and reserved concurrency 8. These defaults are separate from the gateway defaults. The script also creates or updates the SQS event source mapping with batch size 1 and maximum concurrency 8.
- **Event delivery**: the image runs the Lambda Web Adapter, which POSTs non-HTTP events to its pass-through path `/events`. Prover mode serves `/events` and `/health` on the same listener the gateway uses; no new handler framework.
- **Schema**: created by the existing `CREATE TABLE IF NOT EXISTS` block in `PgResolverStore`. `cached_proofs (user_address, day, context_hash, slot, state, nonce, record JSONB, response BYTEA, claimed_at, PRIMARY KEY (user_address, day, context_hash, slot))`. `known_users (user_address PRIMARY KEY, seen_block)`. `registry_cursor (id, block, hash)`. `sweep_cursor (id, day, after_user)`.
- **Deployment env**: `OXIDE_RESOLVER_PROOF_JOB_QUEUE_URL` (unset disables the feature everywhere), `OXIDE_RESOLVER_REGISTRY_START_BLOCK` (lower bound of the `NameClaimed` scan), `OXIDE_RESOLVER_SWEEP_PAGE_SIZE` (default 50 per poll, about 20k users in 80 min).
- **Rollout**: apply Terraform, stage the prover, deploy the watcher, then the gateway. Rolling back the gateway leaves rows unused until `pruneExpired` drops them. Rolling back the prover stops filling and the gateway proves inline.

### Code (`yarn-project/resolver-service`)

1. **`resolver_store.ts`**: add `CachedProof` and `claimCachedProofSlot(user, day, contextHash, slot)` (insert pending; false if a live row exists; a pending row older than the claim timeout is reclaimed, which must stay below the queue's visibility timeout so a redelivered job never skips its own failed claim), `fillCachedProof(key, nonce, record, response)`, `popCachedProof(user, day, contextHash)` (delete ready row, insert resolution, return response, one transaction), `upsertKnownUsers`, `pageKnownUsers(after, limit)`, and get/set of the registry and sweep cursors. `pruneExpired` also deletes cache rows below the retention cutoff.
2. **`pg_resolver_store.ts`**: implement them. Claim is `INSERT ... ON CONFLICT DO NOTHING` plus a reclaim `UPDATE` for stale pending rows. Pop is a transaction: `DELETE ... WHERE state='ready' ... LIMIT 1 RETURNING`, then the existing resolution insert.
3. **`lmdb_resolver_store.ts`**: same methods on maps inside `transactionAsync`, so `all` mode and e2e keep one code path. About 80 lines.
4. **`resolution_context.ts`** (new, about 20 lines): `contextHash(registration)` = keccak of the ABI-encoded user public key, L2 address, rollup version, operator public key, Oxide portal, and deposit fee store, over the `NameRegistration` shape from `registry_reads.ts`.
5. **`gateway.ts`**: split `computeResolveResponse` into `issueResolution(deps, registration, day)` (nonce, derivations, proof; returns the record and encoded response, does not persist) and a per-request wrapper. The wrapper reads the registry and block as today, computes the hash, calls `popCachedProof`; on a miss it calls `issueResolution` and `putResolution` as today. After a hit it posts a job. Net change about 80 lines.
6. **`proof_job_queue.ts`** (new, about 30 lines): `ProofJobQueue { post(userAddress) }` over `@aws-sdk/client-sqs`, plus an in-memory implementation for `all` mode and tests. Posting failures log and never fail a resolve.
7. **`prover_runner.ts`** (new, about 100 lines): `prover` mode. Serves `POST /events` (one SQS record per call) and `/health`. Per job: read the registration, drop unregistered users and users whose operator public key is not the configured one, compute the hash, and for each of `{today, today + 1}` (day from the latest L1 block timestamp) claim, `issueResolution`, `fillCachedProof`. Responds non-2xx on proof or store failure so SQS retries.
8. **`sipa_watcher.ts`**: two steps appended to `pollOnce` after the heartbeat write, each in its own try/catch so they never delay deposit watching. Registration ingest: scan `NameClaimed` from `registry_cursor` (start block on first run) with the existing `logScanWindow` and a hash check for reorgs, upsert `known_users`, post a job per new user, advance the cursor. Sweep: take one page of `known_users` after the sweep cursor, post a job per user, advance; the cursor resets when the day changes.
9. **`config.ts`**: parse the three env vars and the `prover` mode.
10. **`main.ts`**: dispatch `prover` mode to `prover_runner.ts` via dynamic import, as gateway mode is today.
11. **Tests**: store contract suite gains claim, reclaim, fill, pop-with-activation, known-user paging, cursor, and prune cases for both backends. Gateway test covers hit, miss, and stale-context paths. Prover and watcher tests use the in-memory queue and a fake store.
12. **Docs**: `README.md` mode table and config rows, and a one-paragraph note in `sipa.md` that resolutions may be pre-issued.

### Observability

- `RESOLVER_OUTCOME` gains `cache_hit` and `cache_miss` for resolve count and duration.
- New counter `oxide.resolver.proof_job.count` by outcome: `filled`, `skipped`, `failed`.
- Gauge `oxide.resolver.proof_cache.backlog`: known users with no ready next-day row.
- CloudWatch alarms: oldest queue message over 15 min, and DLQ depth over 0.
- Dashboard panels for hit rate, job outcomes, backlog, and queue age in `dashboard.tf`.

### Changed interfaces

- `ResolverStore`: slot claim/fill/pop, known-user upsert/page, registry and sweep cursors.
- `computeResolveResponse` → `issueResolution(deps, registration, day)` plus wrapper.
- `GatewayDeps` and `SIPAWatcher` deps gain `proofJobQueue`.
- `ResolverMode` gains `prover`; `ResolverConfig` gains queue URL, start block, page size.
- `Metrics` gains two definitions and two `RESOLVER_OUTCOME` values.
- `deploy/resolver-gateway-stage.sh` gains mode, concurrency, and event-source inputs.

### Not changed

- No contract or registry update. Pre-issued proofs are ordinary resolutions to the contract.
- No change to nonce allocation, the deposit scan, sanctions screening, or the rate limiter.
- No DynamoDB or Redis writes. Proof correctness depends on one store.

### Review notes

An external review (Codex, gpt-5.6-sol) requested changes to an earlier draft. Adopted: slot claims instead of count-then-insert, dormant rows activated on pop so the deposit scan does not grow, a sweep that posts a job for every user rather than only users missing a next-day row, a separate registry cursor outside the heartbeat path, an operator-key check in the prover, the SQS visibility and permission details, and deploy-owned function creation. Not adopted: a global daily proof budget beyond the concurrency cap, since the cap already bounds spend.
