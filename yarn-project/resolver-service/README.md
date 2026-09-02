# @oxide/resolver-service

The SIPA Resolver. It resolves an ENS name to a counterfactual **SIPA** (Segregated Incoming Payment
Address) and broadcasts funded SIPAs to L2 so the recipient receives a `SIPANote` and an unencrypted log is
emitted for relayers.

Two legs, one binary (`node dest/main.js`), with `OXIDE_RESOLVER_MODE` selecting which run in this process:

- **Gateway** — an EIP-3668 CCIP HTTP server. Per request it reads the user + resolver entry from the AccountRegistry,
  allocates a fresh `(user, day)` nonce, derives `sharedSecretSalt`/`recipientCommitment`/`recoveryAddress`, generates
  the resolver-circuit honk proof, and returns the `(proof, publicInputs)` blob that the SIPAResolver's
  `resolveWithProof` consumes to yield the SIPA.
- **SIPA Watcher** — each poll scans L1 for deposit-token transfers into unfunded SIPAs and once funded broadcasts
  them to L2 via a `SipaBroadcaster`. It also keeps the proof cache fed: it records users from `NameClaimed` logs and
  posts one proof job per user per day.
- **Prover** — serves `POST /events` (an SQS delivery, passed through by the Lambda Web Adapter) and `/health`. Per job
  it makes the current-day and next-day proofs for one user and stores them as dormant cache rows.

| mode      | runs                 | store                                             | rate limiter          |
| --------- | -------------------- | ------------------------------------------------- | --------------------- |
| `all`     | gateway + watcher    | LMDB at `_DATA_DIR` (Postgres when `_DB_URL` set) | Redis at `_REDIS_URL` |
| `gateway` | gateway              | Postgres at `_DB_URL`                             | Redis at `_REDIS_URL` |
| `watcher` | watcher, `/health`   | Postgres at `_DB_URL`                             | —                     |
| `prover`  | `/events`, `/health` | Postgres at `_DB_URL`                             | —                     |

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

## Interim proof cache

Proving one resolve takes seconds, so a proof can be made before the resolve asks for it. When
`OXIDE_RESOLVER_PROOF_JOB_QUEUE_URL` is set, each user holds one unserved row for the current UTC day and one for the
next day. A resolve pops a row that matches `(user, day, context hash)` and returns it; a miss proves inline exactly as
before. The context hash covers every registry value the proof and the SIPA depend on, so a registry change makes the
rows unservable rather than wrong.

A cached row is dormant: it holds the resolution record but is not a watcher record. The pop deletes the row and
inserts the resolution in one transaction, so a served SIPA is always watched and an unserved row never enters the
deposit scan. Jobs come from three places: the watcher when it sees a `NameClaimed` log, the gateway after a served
resolve, and the watcher's daily sweep, which spreads one job per known user over the day. The prover skips users
another operator serves, and claims each slot before it proves, so duplicate jobs cost a store round trip, not a proof.

With the queue URL unset the cache is off everywhere: the gateway proves every resolve inline, the watcher posts
nothing, and prover mode refuses to start. This is an interim measure; a cryptographic fix replaces it later.

### Staging the prover

The deployment steps do not stage the prover yet: they stage the gateway and the watcher. Until they do, the prover is
staged by a second, manual invocation of the gateway stage script, with the same substrate the gateway uses. Take the
queue URL and ARN from the `resolver_proof_job_queue_url` / `resolver_proof_job_queue_arn` Terraform outputs, and the
rest from the deployment env's shared SSM parameters under `resolver-gateway/`:

```bash
MODE=prover \
FUNCTION_NAME=<resolver_prover_function_name output> \
OXIDE_RESOLVER_PROOF_JOB_QUEUE_URL=<queue url> \
EVENT_SOURCE_QUEUE_ARN=<queue arn> \
RESOLVER_SERVICE_URI=... EXECUTION_ROLE_ARN=... KMS_KEY_ARN=... SUBNET_IDS=... SECURITY_GROUP_ID=... \
SECRET_ID_PRIVATE_KEY=... SECRET_ID_DB_URL=... \
OXIDE_RESOLVER_ACCOUNT_REGISTRY_ADDRESS=... OXIDE_RESOLVER_SIPA_FACTORY_ADDRESS=... \
OXIDE_RESOLVER_L1_RPC_URL=... OXIDE_RESOLVER_DEPOSIT_TOKENS=... \
  bash deploy/resolver-gateway-stage.sh
```

The function name must be the `resolver_prover_function_name` Terraform output: the execution role's log grant and the
prover's log group are provisioned for that name only.

The watcher takes the same queue URL through `OXIDE_RESOLVER_PROOF_JOB_QUEUE_URL` (plus the optional
`OXIDE_RESOLVER_REGISTRY_START_BLOCK` and `OXIDE_RESOLVER_SWEEP_PAGE_SIZE`), which the services stage script writes
into its unit env when the variable is set in the deploy environment.

The per-`(IP, name)` rate limiter is enforced strictly: while its store is unreachable every resolve is refused (503)
rather than admitted unchecked. Gateway instances also refuse to resolve unless the shared store holds a watcher
heartbeat from the last ten poll intervals. The watcher writes that heartbeat once an L1 scan completes. Watcher-mode
`/health` enforces the same condition.

Which address the limiter buckets by depends on `OXIDE_RESOLVER_PROXY_KIND`, and every value is load-bearing: pick the
wrong hop and a client either forges its own bucket per request or every client collapses into a single bucket keyed by
the proxy's address. The prod gateway sits behind CloudFront in front of API Gateway (`cloudfront`), reading
`CloudFront-Viewer-Address` — set by CloudFront itself, unforgeable by the client.

## Configuration

| env var                                                 | required      | meaning                                                                                                                                                                                         |
| ------------------------------------------------------- | ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OXIDE_RESOLVER_MODE`                                   | no            | `all` (default) / `gateway` / `watcher` / `prover`                                                                                                                                              |
| `OXIDE_RESOLVER_PRIVATE_KEY`                            | yes           | circuit `resolverPrivateKey` (32-byte hex); its public key must be the one registered on-chain                                                                                                  |
| `OXIDE_RESOLVER_ACCOUNT_REGISTRY_ADDRESS`               | yes           | AccountRegistry contract address — record reads, and the append-only SIPAResolver list the gateway accepts EIP-3668 senders from                                                                |
| `OXIDE_RESOLVER_SIPA_FACTORY_ADDRESS`                   | yes           | SIPAFactory contract address (SIPA create2 prediction)                                                                                                                                          |
| `OXIDE_RESOLVER_L1_RPC_URL`                             | yes           | L1 RPC                                                                                                                                                                                          |
| `OXIDE_RESOLVER_DATA_DIR`                               | watcher + all | data directory (LMDB store plus the ingested-transfers SQLite file)                                                                                                                             |
| `OXIDE_RESOLVER_AZTEC_NODE_URL`                         | watcher + all | Aztec node the watcher broadcasts SIPAs through                                                                                                                                                 |
| `OXIDE_RESOLVER_SIPA_BROADCASTER_ADDRESS`               | watcher + all | L2 `SIPABroadcaster` contract address (32-byte hex)                                                                                                                                             |
| `OXIDE_RESOLVER_L2_ACCOUNT_SECRET`                      | watcher + all | L2 broadcasting account secret (32-byte hex)                                                                                                                                                    |
| `OXIDE_RESOLVER_L2_ACCOUNT_SALT`                        | watcher + all | L2 broadcasting account salt (32-byte hex)                                                                                                                                                      |
| `OXIDE_RESOLVER_DEPOSIT_TOKENS`                         | yes           | comma-separated ERC20s the watcher scans; pinned on first run, changing it fails startup                                                                                                        |
| `OXIDE_RESOLVER_DB_URL`                                 | except `all`  | shared SQL store (`postgres://…`); absent in `all` mode → LMDB under the data dir                                                                                                               |
| `OXIDE_RESOLVER_DB_CA_PATH`                             | no            | CA bundle the SQL store's TLS certificate is verified against; the image defaults it to a baked AWS bundle. Unset → no TLS (local Postgres)                                                     |
| `OXIDE_RESOLVER_REDIS_URL`                              | gateway + all | shared rate-limiter store (`rediss://…`)                                                                                                                                                        |
| `OXIDE_RESOLVER_PROOF_JOB_QUEUE_URL`                    | prover        | SQS queue carrying proof-cache jobs. Unset disables the cache everywhere: every resolve proves inline                                                                                           |
| `OXIDE_RESOLVER_REGISTRY_START_BLOCK`                   | no            | lower bound of the watcher's `NameClaimed` scan, used until the registry cursor exists (default 0)                                                                                              |
| `OXIDE_RESOLVER_SWEEP_PAGE_SIZE`                        | no            | known users the watcher posts a job for per poll (default 50, about 20k users in 80 minutes)                                                                                                    |
| `OXIDE_RESOLVER_PROVER_THREADS`                         | no            | proving threads (default `min(16, cores)`)                                                                                                                                                      |
| `OXIDE_RESOLVER_ACVM_BINARY_PATH`                       | no            | native acvm binary solving the circuit witness, ~0.4 s a resolve faster than the wasm solver noir_js bundles; the image bakes one and points here. Unset → wasm                                 |
| `OXIDE_RESOLVER_LOG_SCAN_WINDOW`                        | no            | max blocks per `eth_getLogs` request when scanning Transfer events (default 1000)                                                                                                               |
| `OXIDE_RESOLVER_SDN_URL`                                | no            | OFAC SDN list (`SDN.XML`) the watcher screens SIPA funders and recovery addresses against (default: the OFAC Sanctions List Service export)                                                     |
| `OXIDE_RESOLVER_HTTP_HOST` / `OXIDE_RESOLVER_HTTP_PORT` | no            | listener bind address (default `127.0.0.1:8081`; `0` picks an ephemeral port)                                                                                                                   |
| `OXIDE_RESOLVER_POLL_INTERVAL_MS`                       | no            | watcher poll cadence (defaults to Ethereum slot length - 12000 ms)                                                                                                                              |
| `OXIDE_RESOLVER_RATE_REQUESTS_PER_HOUR`                 | no            | resolves allowed per `(IP, name)` per hour (default 100)                                                                                                                                        |
| `OXIDE_RESOLVER_PROXY_KIND`                             | no            | `none` \| `apigw` \| `cloudfront`: which ingress fronts the listener, and so where the client IP for rate-limit bucketing comes from. Defaults to `apigw` in gateway mode and `none` elsewhere. |

`OXIDE_RESOLVER_{PRIVATE_KEY,DB_URL,REDIS_URL}_SECRET_ID` are accepted in place of the values themselves: each names an
AWS Secrets Manager secret fetched at startup. That is how the Lambda-hosted gateway is configured — a value in Lambda
env config would be readable via `GetFunctionConfiguration`.

## Tests

`yarn test` runs the LMDB leg of the store contract suite. The Postgres leg and the rate-limiter suite need live
backing services, and skip themselves when not pointed at one:

```bash
docker run --rm -d -p 5432:5432 -e POSTGRES_HOST_AUTH_METHOD=trust postgres:16-alpine
docker run --rm -d -p 6379:6379 valkey/valkey:7-alpine
OXIDE_TEST_PG_URL=postgres://postgres@localhost:5432/postgres \
OXIDE_TEST_REDIS_URL=redis://localhost:6379 yarn test
```
