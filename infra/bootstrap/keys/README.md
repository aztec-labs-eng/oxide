# Signing keys

`prod.keys.yaml` is the authoritative list of every piece of signing or derivation material oxide's
mainnet protocol depends on, checked against the rules in the [`kms`](https://github.com/aztec-labs-eng/kms)
platform repo's registry module. `../keys.tf` consumes it.

Prod is the only environment under KMS custody. dev and staging have no manifest and manage no KMS
keys: their material is testnet throwaway and stays in Secrets Manager. Adding an environment means
adding a `<env>.keys.yaml` — nothing else.

## Tiers

| Tier | Meaning |
|---|---|
| `kms` | KMS holds it; the private half never exists in a process |
| `kms-wrapped` | KMS structurally cannot hold it, so envelope encryption and a custody tier are the whole of the gain |
| `enclave-only` | nobody holds it, by design |

## The keys

★ created by this root · ✓ declared, owned elsewhere or not yet movable

| Key | Signs | Tier | Use case | Blast radius | Owner | |
|---|---|---|---|---|---|---|
| `deployer` | the per-version mainnet L1 tuple broadcast and the env-level contract deploys | kms | A1 | governance | oxide | ★ |
| `resolver-record-owner` | the resolver record's creation and every version-cutover repoint | kms | A2 | governance | oxide | ✓ |
| `tee-registrar` | the L1 `registerTee` transaction for each enclave fleet member | kms | A4 | routine | oxide | ✓ |
| `domain-owner` | NameClaims against the mainnet AccountRegistry | kms | A3 | governance | obsidion | ✓ |
| `resolver-circuit` | nothing — derivation material | kms-wrapped | — | routine | oxide | ✓ |
| `l2-operator-account` | the L2 transaction that consumes the enclave registration message | kms-wrapped | — | routine | oxide | ✓ |
| `l2-resolver-account` | SIPA discovery notes broadcast on L2 | kms-wrapped | — | routine | oxide | ✓ |
| `fee-juice-claim` | nothing — a bearer claim preimage | kms-wrapped | — | routine | oxide | ✓ |
| `enclave-signing` | every note spend, withdrawal finalization and refund, as the TEE co-signature | enclave-only | — | governance | nobody | ✓ |
| `enclave-hpke` | nothing — it decrypts client request payloads | enclave-only | — | routine | nobody | ✓ |

`domain-owner` is obsidion's and is declared for the joint picture; prod stages no account-service, so
oxide holds nothing for it. The two enclave keys are held by nobody — they are generated in the Nitro
enclave at boot and never persisted.

`l1-rpc-url` and `etherscan-api-key` are declared as credentials rather than keys: a bearer secret has
no custody question, since presenting it is using it. At kms v0.1.0 that declaration is inventory
only — nothing provisions, wraps or drift-checks them.

## Adoption

In the order the work actually unblocks:

1. **Apply `deployer`.** Needs the prod account to exist (`../envs/prod.tfvars` still carries
   `REPLACE_WITH_PROD_ACCOUNT_ID`) and the three signing-key inputs in that file filled in.
2. **Move the deploy to `forge script --aws`** with `AWS_KMS_KEY_ID`, and delete
   `yarn-project/scripts/src/deploy/keystore.ts`. Package-free; this is the whole of phase one.
3. **Wire `kms-signer`**, then swap the consumers. Each is a single seam:
   - `tee-registrar` — `yarn-project/tee-registrar/src/registrar_handler.ts` sets
     `process.env.L1_PRIVATE_KEY` from Secrets Manager. This is the **only slot in the estate a
     service role reads at runtime**, so migrating it retires that read, and its blast radius is gas.
   - `resolver-record-owner` — gated on the resolver custody question, not on code.
4. **Seed the four `kms-wrapped` entries.** A manual ceremony per key; nothing here provisions them.
5. **Delete the six unread prod slots** — `domain-owner-key`, `paymaster-signer-key`, `bundler-key`,
   `pimlico-api-key`, `pimlico-sponsorship-policy-id`, `prover-node-url` — and their
   `infra/scripts/seed-secrets.sh` prompts. Independent of every step above.
