# @oxide/resolver-service

The long-running SIPA Resolver. It resolves an ENS name to a counterfactual **SIPA** (Segregated Incoming Payment
Address) and publishes funded resolutions to L2 so the recipient receives a `SIPANote` and an unencrypted log is
emitted for relayers.

Three legs run from one process (`node dest/main.js`):

- **Gateway** — an EIP-3668 CCIP HTTP server. Per request it reads the user + resolver entry from the
  Registry, allocates a fresh `(user, day)` nonce, derives `recipientHash`/`recoveryAddress`, generates
  the resolver-circuit honk proof, and returns the `(proof, publicInputs)` blob that the Registry's
  `resolveWithProof` consumes to yield the SIPA.
- **Watcher** — polls each predicted SIPA for an incoming deposit-token balance and marks it `funded`.
- **Publish worker** — drains funded-but-unpublished resolutions through a `ResolutionPublisher`,
  calling `Publisher.publish_resolution` on L2.

State (per-`(user, day)` nonces, resolution records, watcher cursor) lives in an LMDB store under
`OXIDE_RESOLVER_DATA_DIR`. The gateway additionally keeps an in-memory per-`(IP, name)` rate-limit bucket.

## Configuration

| env var                                                 | required | meaning                                                                                        |
| ------------------------------------------------------- | -------- | ---------------------------------------------------------------------------------------------- |
| `OXIDE_RESOLVER_PRIVATE_KEY`                            | yes      | circuit `resolverPrivateKey` (32-byte hex); its public key must be the one registered on-chain |
| `OXIDE_RESOLVER_REGISTRY_ADDRESS`                       | yes      | Registry contract address                                                                      |
| `OXIDE_RESOLVER_L1_RPC_URL`                             | yes      | L1 / anvil RPC                                                                                 |
| `OXIDE_RESOLVER_DATA_DIR`                               | yes      | LMDB data directory                                                                            |
| `OXIDE_RESOLVER_DEPOSIT_TOKENS`                         | no       | comma-separated ERC20 addresses the watcher scans                                              |
| `OXIDE_RESOLVER_HTTP_HOST` / `OXIDE_RESOLVER_HTTP_PORT` | no       | gateway bind address (default `127.0.0.1:8081`; `0` picks an ephemeral port)                   |
| `OXIDE_RESOLVER_POLL_INTERVAL_MS`                       | no       | watcher / publish-worker poll cadence (default 5000)                                           |
| `OXIDE_RESOLVER_RATE_REQUESTS_PER_HOUR`                 | no       | resolves allowed per `(IP, name)` per hour (default 20)                                        |

The L2 publish worker is enabled only when `OXIDE_RESOLVER_AZTEC_NODE_URL` is set; it then also requires
`OXIDE_RESOLVER_PUBLISHER_ADDRESS`, `OXIDE_RESOLVER_L2_ACCOUNT_SECRET`, `OXIDE_RESOLVER_L2_ACCOUNT_SALT`,
and `OXIDE_RESOLVER_SPONSORED_FPC_ADDRESS`. Without it, the service runs gateway + watcher only.

## Tests

- **Unit** (`yarn test`): nonce atomicity + `MAX_NONCE` cap, rate limiter, watcher state transitions,
  publish-worker dedup/retry against `MockPublisher`.
- **e2e + watcher integration**: `@oxide/end-to-end`'s `resolver_service.test.ts` drives the full ENS
  resolution path — a viem client with CCIP read enabled calls `resolve()`, the OffchainLookup hits the
  live in-process gateway, and the returned SIPA is asserted equal to `predictDepositAddress`.

TODO(benesjan): test this.

### Manual L2 publishing verification (no CI harness)

The `AztecResolutionPublisher` is not exercised in CI — `@oxide/end-to-end` has no L2 sandbox harness.
Verify it against a running sandbox:

1. Start an Aztec sandbox and deploy the `Publisher` contract; note its address and the sandbox's
   SponsoredFPC address.
2. Set the L2 env vars above (`OXIDE_RESOLVER_AZTEC_NODE_URL`, `OXIDE_RESOLVER_PUBLISHER_ADDRESS`,
   account secret/salt, sponsored FPC) plus the core L1 vars, then `yarn start`.
3. Drive a resolution through the gateway and fund its SIPA so the watcher marks it `funded`.
4. Confirm the publish worker lands a tx and the recipient's PXE sees a `SIPANote` plus the creation-args
   private log. `message_secret == sharedSecret`, so the contract's `compute_stealth_recipient_hash`
   matches the gateway's `deriveRecipientHash`.
