# infra/

Top-level home for oxide infrastructure assets that are *not* Terraform code itself. The Terraform stacks and modules live at `../terraform/`; this directory hosts everything else the infra phases produce.

Right now (post Phase 0) this directory exists primarily as a documentation anchor. Phases 2 / 3 / 4 fill it in:

| Path | Owner | Created in |
|------|-------|------------|
| `contracts/manifests/<env>.json` | release manager | Phase 2.5 (L1+L2 contract deploys via Safe) |
| `runbooks/` | ops | Phase 8 |
| `pcr0-registry/` | release-tee workflow | Phase 3 (the registry itself is published to S3, not committed; this folder holds local tooling / verifier configs) |

## AWS topology

oxide enrolls under the existing aztec-labs AWS Organization. The org root is `278380418400` (`joe@aztec-labs.com`), org ID `o-52h87hybly`, federated to Google Workspace via SAML through AWS IAM Identity Center. The org's audit trail is `aztec-ca-sentinel` in `eu-west-2` — that covers our CloudTrail story and is **not** managed from this repo.

| env name | account ID | label in SSO portal | region | Provenance |
|----------|-----------|---------------------|--------|------------|
| `local` | n/a | n/a | n/a | anvil + aztec sandbox, no AWS |
| `dev` | `694559095512` | `Aztec Enclave` (renaming to `oxide-dev` is cosmetic / optional) | `us-east-1` | Adopted in place; the existing `oxide-tee-test` CFN stack continues to run alongside Terraform-managed resources until Phase 4 migrates it. |
| `staging` | TBD | `oxide-staging` | `us-east-1` | Requested from `joe@aztec-labs.com` ahead of Phase 2 |
| `prod` | TBD | `oxide-prod` | `us-east-1` | Requested from `joe@aztec-labs.com` ahead of Phase 10 |

A future `oxide-shared` services account may hold the Terraform state backend; that's tracked under Phase 4. Phase 0 keeps the state backend inside `oxide-dev`.

The `oxide` AWS CLI profile is the SSO session into `dev`. `aws sts get-caller-identity --profile oxide` should return an `AROA…` ARN under `694559095512`.

## Terraform layout

```
terraform/
├── bootstrap/                   # State backend + account baseline. Apply once per account, by hand, with local state, then `terraform init -migrate-state`.
│   ├── main.tf                  # KMS, S3, DynamoDB, module.account
│   ├── backend.s3.tf.disabled   # Activated after first apply; see bootstrap/README.md
│   └── README.md
├── modules/
│   ├── oxide-account/           # Per-account baseline (EBS encryption, S3 PAB, observability viewer role)
│   ├── github-oidc/             # OIDC provider + per-pipeline IAM roles
│   └── env-registry/            # Single source of truth for the local|dev|staging|prod enum
├── envs/
│   ├── dev/                     # Active; references modules/* and uses the S3 backend
│   ├── staging/                 # Placeholder; activated in Phase 2
│   └── prod/                    # Placeholder; activated in Phase 10
└── test/                        # bats tests of plan output + module fixtures
```

`@oxide/infra` (in `terraform/package.json`) exists for Changesets discovery so routine infra changes can ship through the same `.changeset/<slug>.md` pipeline as the TS workspaces — see `devops.md` §3.5.1. The actual artifact is the Terraform code itself.

## State backend

- S3 bucket: `oxide-tfstate-694559095512` (versioned, KMS-encrypted with `alias/oxide-tfstate`, public access blocked, `prevent_destroy = true`).
- DynamoDB lock table: `oxide-tfstate-locks` (PITR enabled).
- State key prefix: `oxide/<env>/terraform.tfstate`.

All envs share one bucket; per-env keys provide isolation. Cross-env operations therefore require explicit role-switching (a `terraform apply` against `envs/staging/` cannot touch `oxide/dev/terraform.tfstate`).

## GitHub OIDC

`terraform/envs/dev/main.tf` provisions the OIDC provider plus these roles:

| role suffix | trust subject | what it can do |
|-------------|---------------|----------------|
| `oxide-ci-readonly-dev` | `repo:aztec-labs-eng/oxide:pull_request` | `ReadOnlyAccess` on the dev account |
| `oxide-cd-infra-dev` | `repo:aztec-labs-eng/oxide:ref:refs/heads/main` | `AdministratorAccess` (will tighten to a tagged-down policy in Phase 4) |

Reuse for staging/prod is one-line: copy the dev stack and change `account_id` + the subject patterns. The module refuses bare `:*` wildcard subjects at plan time.

## Bootstrap flow (first-time apply)

See [`../terraform/bootstrap/README.md`](../terraform/bootstrap/README.md) for the exact step-by-step. Summary:

1. `AWS_PROFILE=oxide aws sts get-caller-identity` → confirm `694559095512`.
2. `cd terraform/bootstrap && terraform init && terraform plan -out plan.bin`.
3. Eyeball the plan. Apply: `terraform apply plan.bin`.
4. Back up `terraform.tfstate` *outside the repo*.
5. `mv backend.s3.tf.disabled backend.s3.tf && terraform init -migrate-state -force-copy`.
6. Re-`plan` to confirm no drift.

After step 6, each env stack can `terraform init` against the S3 backend directly.

## Coexistence with the pre-existing CFN stacks

The `dev` account already runs two CloudFormation stacks that Terraform must leave alone:

1. **`oxide-tee-test`** — the live TEE test rig from `enclave/aws/stack.yaml`. Phase 4 imports it into `terraform/modules/nitro-host/` via a behavior-equivalence test gate. Until then: don't touch it from Terraform, and don't run `aws cloudformation delete-stack oxide-tee-test` thinking it's stale.
2. **`StackSet-AWS-QuickSetup-SSM-*`** — managed from the org mgmt account (`278380418400`). Not ours; ignore.

If a Terraform plan ever proposes to touch one of these, that's a bug — investigate before applying.

## Common operations

- Format Terraform: `./bootstrap.sh format` (forwards to `terraform fmt -recursive terraform`).
- Format + validate (CI mode): `./bootstrap.sh format --check`.
- Run plan-shape tests: `bats terraform/test/*.bats`.
- Run hook tests: `bats .claude/hooks/test/*.bats`.
