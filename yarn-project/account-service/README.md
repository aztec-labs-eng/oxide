# @oxide/account-service

A **test-only** implementation of the three operator services behind Oxide account abstraction:

- **bundler service** — submits signed UserOps through the canonical ERC-4337 EntryPoint.
- **paymaster service** — sponsors UserOps.
- **domain gatekeeper service** — signs the registry domain-owner `NameClaim` that authorizes a name claim.

The bundler and paymaster each have two implementations, selected at boot by `OXIDE_ACCOUNT_PIMLICO_API_KEY`: when set, they proxy to Pimlico (their verifying paymaster sponsors and re-prices ops; their bundler submits); when unset, they self-operate (sponsorships signed for our own `OxidePaymaster` contract, ops bundled via `handleOps` from a funded EOA). The HTTP interface is identical in both modes.

> ⚠️ **It verifies nothing and lets everything through.** The paymaster service sponsors any UserOp it's handed, the
> gatekeeper authorizes any `(nameHash, userAddress)` it's asked to, and the bundler relays whatever it's
> given. There is no auth, eligibility, ownership, rate-limiting, or policy of any kind. It exists to stand in
> for real, gated operator services during local/integration testing — **do not deploy it anywhere real.**

## Usage

```bash
yarn build
yarn start        # listens on OXIDE_ACCOUNT_HTTP_HOST:OXIDE_ACCOUNT_HTTP_PORT (default 127.0.0.1:8082)
```

Each service is mounted under `/{name}`:

| Method | Path                 | Body                        | Returns                                                                                       |
| ------ | -------------------- | --------------------------- | --------------------------------------------------------------------------------------------- |
| GET    | `/health`            | —                           | `{ status }`                                                                                  |
| GET    | `/{service}/info`    | —                           | that service's mode + wired contracts/addresses                                               |
| POST   | `/bundler/bundle`    | `{ userOp }`                | `{ userOpHash }`                                                                              |
| POST   | `/bundler/receipt`   | `{ userOpHash }`            | `{ receipt: { txHash, success } \| null }` (null while pending)                               |
| POST   | `/paymaster/sponsor` | `{ userOp }`                | `{ accountGasLimits, preVerificationGas, gasFees, paymasterAndData, validUntil, validAfter }` |
| POST   | `/domain/sign`       | `{ nameHash, userAddress }` | `{ signature, nonce, deadline }`                                                              |

## Metrics

When an OTLP endpoint is set, the service exports `oxide.account_service.request.count` and `oxide.account_service.request.duration` through `@oxide/telemetry`. Each request that reaches a POST route above records its operation (`bundle`, `receipt`, `sponsor`, or `sign_name`) and one of these outcomes:

| Outcome                | Cause                                                                    |
| ---------------------- | ------------------------------------------------------------------------ |
| `success`              | The service answered with a result.                                      |
| `invalid_request`      | The body failed validation.                                              |
| `upstream_rejected`    | Pimlico returned a JSON-RPC error.                                       |
| `upstream_unavailable` | Pimlico was unreachable, returned a non-2xx status, or returned no JSON. |
| `client_aborted`       | The client closed the connection before the response.                    |
| `internal_error`       | Any other failure, for example an L1 RPC error in self mode.             |

`/health`, `/{service}/info`, and JSON bodies that fail to parse record nothing.

## Environment variables

```
# shared
OXIDE_ACCOUNT_CHAIN_ID
OXIDE_ACCOUNT_L1_RPC_URL
OXIDE_ACCOUNT_HTTP_HOST                       # default 127.0.0.1
OXIDE_ACCOUNT_HTTP_PORT                       # default 8082
OTEL_EXPORTER_OTLP_METRICS_ENDPOINT           # optional; unset makes every metric a no-op (see @oxide/telemetry)

# pimlico mode (set the key to enable; the self-mode vars below are then unused)
OXIDE_ACCOUNT_PIMLICO_API_KEY
OXIDE_ACCOUNT_PIMLICO_SPONSORSHIP_POLICY_ID   # optional

# bundler (self mode)
OXIDE_ACCOUNT_BUNDLER_PRIVATE_KEY             # 32-byte hex — EOA that self-bundles

# paymaster (self mode)
OXIDE_ACCOUNT_PAYMASTER                        # verifying paymaster contract
OXIDE_ACCOUNT_PAYMASTER_SIGNER_PRIVATE_KEY     # 32-byte hex — sponsorship signer
OXIDE_ACCOUNT_PAYMASTER_VALIDITY_WINDOW_SECONDS # default 3600
OXIDE_ACCOUNT_PAYMASTER_VERIFICATION_GAS_LIMIT  # default 100000
OXIDE_ACCOUNT_PAYMASTER_POSTOP_GAS_LIMIT        # default 50000

# domain gatekeeper
OXIDE_ACCOUNT_NAME_REGISTRY                     # NameRegistry contract
OXIDE_ACCOUNT_DOMAIN_OWNER_PRIVATE_KEY          # 32-byte hex — domain owner
OXIDE_ACCOUNT_DOMAIN_VALIDITY_WINDOW_SECONDS    # default 3600
```
