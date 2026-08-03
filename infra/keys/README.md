# infra/keys — oxide's signing keys

The inventory of every key oxide's protocol depends on, one manifest per environment, against the
rules in the [`kms`](https://github.com/aztec-labs-eng/kms) platform repo's registry module. The
terraform root that consumes these manifests is on `rq/kms-key-registry-tf`.

## Tiers

| Tier | Meaning | Entries |
|---|---|---|
| `kms` | KMS holds it; the private half never exists in a process | `deployer`, `tee-registrar`, `resolver-record-owner`, `domain-owner`, `paymaster-signer`, `bundler`, `relayer` |
| `kms-wrapped` | KMS structurally cannot hold it; envelope encryption and a custody tier are the whole of the gain | `resolver-circuit`, `l2-operator-account`, `l2-resolver-account`, `fee-juice-claim` |
| `enclave-only` | nobody holds it, by design | `enclave-signing`, `enclave-hpke` |

## The keys

★ created by this root · ✓ declared, owned elsewhere or not yet movable · ✕ held today, deleted
rather than migrated · — not held on that environment.

| Key | Signs | Tier | Use case | Blast radius | dev | staging | prod |
|---|---|---|---|---|---|---|---|
| `deployer` | the per-version L1 tuple broadcast and the env-level contract deploys | kms | A1 | governance on prod, routine on test | ★ | ★ | ★ |
| `resolver-record-owner` | the resolver record's creation and every version-cutover repoint | kms | A2 | governance | ✓ | ✓ | ✓ |
| `tee-registrar` | the L1 `registerTee` transaction for each enclave fleet member | kms | A4 | routine | ✓ | ✓ | ✓ |
| `domain-owner` | NameClaims against the AccountRegistry | kms | A3 | governance | ✓ | ✓ | ✓ |
| `paymaster-signer` | sponsorship approvals for the sample account-service | kms | A3 | routine | ✕ | ✕ | — |
| `bundler` | `handleOps` bundling for the sample account-service | kms | A4 | routine | ✕ | ✕ | — |
| `relayer` | SIPA sweeps, batched withdrawal finalizations, L1-op executions | kms | A4 | routine | ✓ | ✓ | — |
| `resolver-circuit` | nothing — derivation material | kms-wrapped | — | routine | ✓ | ✓ | ✓ |
| `l2-operator-account` | the L2 transaction that consumes the enclave registration message | kms-wrapped | — | routine | ✓ | ✓ | ✓ |
| `l2-resolver-account` | SIPA discovery notes broadcast on L2 | kms-wrapped | — | routine | ✓ | ✓ | ✓ |
| `fee-juice-claim` | nothing — a bearer claim preimage | kms-wrapped | — | routine | — | — | ✓ |
| `enclave-signing` | every note spend, withdrawal finalization and refund, as the TEE co-signature | enclave-only | — | governance | ✓ | ✓ | ✓ |
| `enclave-hpke` | nothing — it decrypts client request payloads | enclave-only | — | routine | ✓ | ✓ | ✓ |

12 on dev and staging, 10 on prod. Which environment holds which follows from the capability table in
`yarn-project/deploy-lib/src/env_profile.ts`, not from a per-file decision.

Owners are `aztec-labs (oxide)` except: `resolver-record-owner`, `resolver-circuit` and
`l2-resolver-account` are contested; prod's `domain-owner` is obsidion's and is declared here only
for the joint picture; the two enclave keys are held by nobody, by design; and `domain-owner`,
`paymaster-signer` and `bundler` on the test envs are stand-ins for a tenant's own key rather than
keys oxide should hold long-term.

`paymaster-signer` and `bundler` are the only two entries with an end date: the AA stack moves to
Pimlico, which deletes them rather than migrating them. Their entries stay so the inventory records
that as a decision. Prod holds no such material, but its Secrets Manager slots for both — plus
`domain-owner-key`, `pimlico-api-key` and `pimlico-sponsorship-policy-id` — exist unread, because
the bootstrap root creates all twelve slots on every environment with no conditional. Five slots to
delete, no keys to move.

## Adoption

In the order the work actually unblocks:

1. **Apply this root.** Needs `github_oidc_provider_arn` from the bootstrap output, and a `kms_ref`
   tag that exists — `main.tf` currently pins `v0.1.0`, which has not been cut.
2. **Move the deploy to `forge script --aws`** with `AWS_KMS_KEY_ID`, and delete
   `yarn-project/scripts/src/deploy/keystore.ts`. Package-free; this is the whole of phase one.
3. **Publish `kms-signer`**, then swap the consumers. Each is a single seam:
   - `tee-registrar` — `yarn-project/tee-registrar/src/registrar_handler.ts` sets
     `process.env.L1_PRIVATE_KEY` from Secrets Manager. This is the **only slot in the estate a
     service role reads at runtime**, so migrating it retires that read. Nothing about it is
     contested and its blast radius is gas, which makes it the cleanest end state in the inventory —
     it is simply not the unblocked one.
   - `domain-owner` — `yarn-project/account-service/src/services/domain/config.ts` builds the account
     once and the service only ever calls `.signTypedData` and `.address`, so a KMS account drops in
     unchanged.
   - `resolver-record-owner` — blocked on the contested resolver custody question, not on code.
4. **`relayer` needs new code, not a package.** `SIGNER_BACKENDS` in
   `yarn-project/oxide-relayer/src/cli/config.ts` is `['env', 'keystore']`; a `kms` backend has to
   exist first. Third-party operators keep their own keys either way.
5. **Delete the five unread prod slots** — `domain-owner-key`, `paymaster-signer-key`,
   `bundler-key`, `pimlico-api-key`, `pimlico-sponsorship-policy-id` — and their
   `infra/scripts/seed-secrets.sh` prompts. Independent of every step above, since nothing reads
   them on any path.
