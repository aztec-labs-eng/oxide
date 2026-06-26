# @oxide/account-service

A **test-only** implementation of the three operator services behind Oxide account abstraction:

- **bundler service** — deploys accounts, relays the bootstrap→r1 handover, and submits signed UserOps through the canonical ERC-4337 EntryPoint.
- **paymaster service** — signs the sponsorship for a UserOp that paymaster contract later verifies,
- **domain gatekeeper service** — signs the registry domain-owner `NameClaim` that authorizes a name claim.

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

| Method | Path                 | Body                                                | Returns                                               |
| ------ | -------------------- | --------------------------------------------------- | ----------------------------------------------------- |
| GET    | `/health`            | —                                                   | `{ status }`                                          |
| GET    | `/{service}/info`    | —                                                   | that service's wired contracts + operator address     |
| POST   | `/bundler/bootstrap` | `{ bootstrap, r1Key, metadata?, upgradeSignature }` | `{ account, deployed, deployTxHash?, upgradeTxHash }` |
| POST   | `/bundler/bundle`    | `{ userOp }`                                        | `{ txHash }`                                          |
| POST   | `/paymaster/sponsor` | `{ userOp }`                                        | `{ userOp, userOpHash, validUntil, validAfter }`      |
| POST   | `/domain/sign`       | `{ nameHash, userAddress }`                         | `{ signature, nonce, deadline }`                      |

Tx-sending endpoints return the L1 tx hash without waiting for the receipt (the caller tracks it); `bundler/bootstrap` waits only for the deploy, since the upgrade depends on it. The sponsor's validity window and nonce/deadline are minted server-side from config — they are never taken from the request.

## Environment variables

```
# shared
OXIDE_ACCOUNT_CHAIN_ID
OXIDE_ACCOUNT_L1_RPC_URL
OXIDE_ACCOUNT_HTTP_HOST                       # default 127.0.0.1
OXIDE_ACCOUNT_HTTP_PORT                       # default 8082

# bundler
OXIDE_ACCOUNT_FACTORY                         # OxideAccount CREATE2 factory
OXIDE_ACCOUNT_BUNDLER_PRIVATE_KEY             # 32-byte hex — EOA that deploys/upgrades/bundles

# paymaster
OXIDE_ACCOUNT_PAYMASTER                        # verifying paymaster contract
OXIDE_ACCOUNT_PAYMASTER_SIGNER_PRIVATE_KEY     # 32-byte hex — sponsorship signer
OXIDE_ACCOUNT_PAYMASTER_VALIDITY_WINDOW_SECONDS # default 3600
OXIDE_ACCOUNT_PAYMASTER_VERIFICATION_GAS_LIMIT  # default 100000
OXIDE_ACCOUNT_PAYMASTER_POSTOP_GAS_LIMIT        # default 50000

# domain gatekeeper
OXIDE_ACCOUNT_REGISTRY                          # name registry contract
OXIDE_ACCOUNT_DOMAIN_OWNER_PRIVATE_KEY          # 32-byte hex — domain owner
OXIDE_ACCOUNT_DOMAIN_VALIDITY_WINDOW_SECONDS    # default 3600
```
