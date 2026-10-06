# @oxide/account-service

A **test-only** implementation of the operator service behind Oxide account abstraction:

- **domain gatekeeper service** — signs the registry domain-owner `NameClaim` that authorizes a name claim.

> ⚠️ **It verifies nothing and lets everything through.** The gatekeeper authorizes any `(nameHash, userAddress)` it's
> asked to. There is no auth, eligibility, ownership, rate-limiting, or policy of any kind. It exists to stand in
> for a real, gated operator service during local/integration testing — **do not deploy it anywhere real.**

## Usage

```bash
yarn build
yarn start        # listens on OXIDE_ACCOUNT_HTTP_HOST:OXIDE_ACCOUNT_HTTP_PORT (default 127.0.0.1:8082)
```

Each service is mounted under `/{name}`:

| Method | Path              | Body                        | Returns                                  |
| ------ | ----------------- | --------------------------- | ---------------------------------------- |
| GET    | `/health`         | —                           | `{ status }`                             |
| GET    | `/{service}/info` | —                           | that service's wired contracts/addresses |
| POST   | `/domain/sign`    | `{ nameHash, userAddress }` | `{ signature, nonce, deadline }`         |

## Environment variables

```
# shared
OXIDE_ACCOUNT_CHAIN_ID
OXIDE_ACCOUNT_HTTP_HOST                       # default 127.0.0.1
OXIDE_ACCOUNT_HTTP_PORT                       # default 8082

# domain gatekeeper
OXIDE_ACCOUNT_NAME_REGISTRY                     # NameRegistry contract
OXIDE_ACCOUNT_DOMAIN_OWNER_PRIVATE_KEY          # 32-byte hex — domain owner
OXIDE_ACCOUNT_DOMAIN_VALIDITY_WINDOW_SECONDS    # default 3600
```
