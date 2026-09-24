# @oxide/resolver-service

The SIPA resolver resolves an ENS name to a counterfactual **SIPA** (Segregated Incoming Payment Address). It broadcasts funded SIPAs on L2.

Two legs, one binary (`node dest/main.js`), with `OXIDE_RESOLVER_MODE` selecting which run in this process:

- **Gateway** — an EIP-3668 CCIP HTTP server. Per request it reads the user + resolver entry through the NameRegistry,
  allocates a fresh `(user, day)` nonce, derives `sharedSecretSalt`/`recipientCommitment`/`recoveryCommitment`, generates
  the resolver-circuit honk proof, and returns the `(proof, publicInputs)` blob that the SIPAResolver's
  `resolveWithProof` consumes to yield the SIPA.
- **SIPA Watcher** — watches resolved SIPAs and broadcasts them on L2 when funded.

| mode      | runs               | store                                             | rate limiter          |
| --------- | ------------------ | ------------------------------------------------- | --------------------- |
| `all`     | gateway + watcher  | LMDB at `_DATA_DIR` (Postgres when `_DB_URL` set) | Redis at `_REDIS_URL` |
| `gateway` | gateway            | Postgres at `_DB_URL`                             | Redis at `_REDIS_URL` |
| `watcher` | watcher, `/health` | Postgres at `_DB_URL`                             | —                     |

`all` is the default and exists for e2e, which drives both halves in one process. The split modes are what deploys:
many gateway instances and one watcher over a shared SQL store, so gateway capacity is instance count.

State (per-`(user, day)` nonces, resolution records, watcher cursor, readiness heartbeat) lives in that store. Independently, the watcher
ingests every deposit-token `Transfer` into a SQLite table under `OXIDE_RESOLVER_DATA_DIR`, unfiltered by recipient, and
matches unfunded SIPAs against it locally; that cache is re-derivable from L1, so the table carries a schema version and
a file at any other version is dropped and rebuilt rather than migrated. Rows are kept for seven days, except rows whose
recipient is a funded or broadcasted resolution: those hold the funder evidence the screen reads, so they are kept until
the resolution leaves the store.

Before a funded SIPA is broadcast the watcher reads its locally indexed deposit-token funders and checks each sender, plus
the resolution's recovery address, against the OFAC SDN list downloaded from `OXIDE_RESOLVER_SDN_URL` at startup and
refreshed daily. A match retains the resolution in the blocked state (the recipient's path is the recovery kit); a failed
screen or broadcast defers the record to the next poll. A resolution only reaches the funded state because the index saw a
transfer into it, so an index with no funder for it is missing evidence, not proof of a clean SIPA: the screen refuses and
the record waits. Startup fails while the list cannot be fetched, and a failed refresh exits so the service supervisor can
restart it.

A screen that repeats `cannot have its funders screened` (the `unscreenable` broadcast outcome in telemetry) means the
index lost the blocks that funded the SIPA (a wiped data dir); refill it by moving `last_scanned_block` back to a block
below the funding transfer, which makes the next poll re-ingest that range.

The per-`(IP, name)` rate limiter is enforced strictly: while its store is unreachable every resolve is refused (503)
rather than admitted unchecked. Gateway instances also refuse to resolve unless the shared store holds a watcher
heartbeat from the last ten poll intervals. The watcher writes that heartbeat once an L1 scan completes. Watcher-mode
`/health` enforces the same condition.

Which address the limiter buckets by depends on `OXIDE_RESOLVER_PROXY_KIND`, and every value is load-bearing: pick the
wrong hop and a client either forges its own bucket per request or every client collapses into a single bucket keyed by
the proxy's address. The prod gateway sits behind CloudFront in front of API Gateway (`cloudfront`), reading
`CloudFront-Viewer-Address` — set by CloudFront itself, unforgeable by the client.

## Configuration

| env var                                                 | required          | meaning                                                                                                                                                                                         |
| ------------------------------------------------------- | ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OXIDE_RESOLVER_MODE`                                   | no                | `all` (default) / `gateway` / `watcher`                                                                                                                                                         |
| `OXIDE_RESOLVER_PRIVATE_KEY`                            | yes               | circuit `resolverPrivateKey` (32-byte hex); its public key must be the one registered on-chain                                                                                                  |
| `OXIDE_RESOLVER_NAME_REGISTRY_ADDRESS`                  | yes               | NameRegistry contract address — record reads go through it                                                                                                                                      |
| `OXIDE_RESOLVER_ADDRESS`                                | yes               | Resolver module this service answers for, and the only EIP-3668 sender the gateway accepts                                                                                                      |
| `OXIDE_RESOLVER_SIPA_FACTORY_ADDRESS`                   | yes               | SIPAFactory contract address (SIPA create2 prediction)                                                                                                                                          |
| `OXIDE_RESOLVER_L1_RPC_URL`                             | yes               | L1 RPC                                                                                                                                                                                          |
| `OXIDE_RESOLVER_DATA_DIR`                               | except gateway    | data directory (LMDB store plus the ingested-transfers SQLite file)                                                                                                                             |
| `OXIDE_RESOLVER_AZTEC_NODE_URL`                         | except gateway    | Aztec node the watcher broadcasts SIPAs through                                                                                                                                                 |
| `OXIDE_RESOLVER_BROADCASTER_ADDRESS`                    | except gateway    | L2 `Broadcaster` contract address (32-byte hex)                                                                                                                                             |
| `OXIDE_RESOLVER_L2_ACCOUNT_SECRET`                      | except gateway    | L2 broadcasting account secret (32-byte hex)                                                                                                                                                    |
| `OXIDE_RESOLVER_L2_ACCOUNT_SALT`                        | except gateway    | L2 broadcasting account salt (32-byte hex)                                                                                                                                                      |
| `OXIDE_RESOLVER_OPERATION_EXECUTOR`                     | except gateway    | `OperationExecutor` every broadcast sweep names as its paid relayer; the manifest's `operationExecutor` for the version                                                                        |
| `OXIDE_RESOLVER_DEPOSIT_SUBSIDY`                | no                | `DepositSubsidy` the broadcast sweeps run through, so relayers earn the subsidy; must serve the SIPAs' portal. Unset → sweeps earn the fee alone                                          |
| `OXIDE_RESOLVER_DEPOSIT_TOKENS`                         | yes               | comma-separated ERC20s the watcher scans; pinned on first run, changing it fails startup                                                                                                        |
| `OXIDE_RESOLVER_DB_URL`                                 | gateway + watcher | shared SQL store (`postgres://…`); absent in `all` mode → LMDB under the data dir                                                                                                               |
| `OXIDE_RESOLVER_DB_CA_PATH`                             | no                | CA bundle the SQL store's TLS certificate is verified against; the image defaults it to a baked AWS bundle. Unset → no TLS (local Postgres)                                                     |
| `OXIDE_RESOLVER_REDIS_URL`                              | except watcher    | shared rate-limiter store (`rediss://…`)                                                                                                                                                        |
| `OXIDE_RESOLVER_PROVER_THREADS`                         | no                | proving threads (default `min(16, cores)`)                                                                                                                                                      |
| `OXIDE_RESOLVER_NOIR_EXECUTE_BINARY_PATH`               | no                | `noir-execute` binary from a noir release that solves the circuit witness natively, faster than the wasm solver noir_js bundles and to the same witness; the image bakes one and points here. Unset → wasm |
| `OXIDE_RESOLVER_LOG_SCAN_WINDOW`                        | no                | max blocks per `eth_getLogs` request when scanning Transfer events (default 1000)                                                                                                               |
| `OXIDE_RESOLVER_SDN_URL`                                | no                | OFAC SDN list (`SDN.XML`) the watcher screens SIPA funders and recovery addresses against (default: the OFAC Sanctions List Service export)                                                     |
| `OXIDE_RESOLVER_MANIFEST_URL`                           | no                | deployment-env manifest; when set, the watcher also runs the L1 operation monitor over every `l1-operation` entry (below)                                                                          |
| `OXIDE_RESOLVER_HTTP_HOST` / `OXIDE_RESOLVER_HTTP_PORT` | no                | listener bind address (default `127.0.0.1:8081`; `0` picks an ephemeral port)                                                                                                                   |
| `OXIDE_RESOLVER_POLL_INTERVAL_MS`                       | no                | watcher poll cadence (defaults to Ethereum slot length - 12000 ms)                                                                                                                              |
| `OXIDE_RESOLVER_RATE_REQUESTS_PER_HOUR`                 | no                | resolves allowed per `(IP, name)` per hour (default 100)                                                                                                                                        |
| `OXIDE_RESOLVER_PROXY_KIND`                             | no                | `none` \| `apigw` \| `cloudfront`: which ingress fronts the listener, and so where the client IP for rate-limit bucketing comes from. Defaults to `apigw` in gateway mode and `none` elsewhere. |

`OXIDE_RESOLVER_{PRIVATE_KEY,DB_URL,REDIS_URL}_SECRET_ID` are accepted in place of the values themselves: each names an
AWS Secrets Manager secret fetched at startup. That is how the Lambda-hosted gateway is configured — a value in Lambda
env config would be readable via `GetFunctionConfiguration`.

## L1 operation monitor

When `OXIDE_RESOLVER_MANIFEST_URL` is set, the watcher process also runs the L1 operation monitor in its own loop, once a minute. It reads `L1Operation` events from the Broadcaster of every manifest entry with `withdrawalProtocol: "l1-operation"`. It decodes each broadcast tx while the node still holds it, and records each withdrawal and swap in `operations.sqlite3` under the data dir. It then checks L1 up to the finalized block:

- A withdrawal settles when the L1 Outbox emits `MessageConsumed` for its L2-to-L1 message hash.
- A swap settles when the swap escrow factory emits `SwapEscrowExecuted` for its escrow, or the escrow emits `SwapEscrowRecovered`.
- An operation whose tx the node no longer holds, or whose withdrawal message is ambiguous, is recorded as `unverified` and reported for a day.

It publishes `oxide.resolver.operation.open` and `oxide.resolver.operation.oldest_age` by `oxide.resolver.operation_kind`, and `oxide.resolver.operation_monitor.age`. A failed cycle is logged and retried. It never delays the SIPA watcher. Coverage starts at the proven L2 block when the monitor first runs.

## Tests

`yarn test` runs the LMDB leg of the store contract suite. The Postgres leg and the rate-limiter suite need live
backing services, and skip themselves when not pointed at one:

```bash
docker run --rm -d -p 5432:5432 -e POSTGRES_HOST_AUTH_METHOD=trust postgres:16-alpine
docker run --rm -d -p 6379:6379 valkey/valkey:7-alpine
OXIDE_TEST_PG_URL=postgres://postgres@localhost:5432/postgres \
OXIDE_TEST_REDIS_URL=redis://localhost:6379 yarn test
```
