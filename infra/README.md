# oxide-infra

The shared-infra subsystem of the oxide monorepo: the version-independent AWS substrate every oxide version deploys onto. The protocol itself — the portal, TEE registration, the refund flows — lives at the repo root (see [../engineering-design-docs/oxide.md](../engineering-design-docs/oxide.md)); this subtree only provisions the account-level resources those protocol contracts run on, one AWS account per environment (`dev` exists; `staging` / `prod` are yet to be created).

This directory owns the **run-once-per-account** concerns so that the per-version deploy (the `yarn-project/`, `l1-contracts/`, and `noir-projects/` trees at the repo root) does only per-version work and reads shared handles from SSM.

Each oxide version gets its own `(L1 portal, L2 token, enclave)` tuple, deployed from a version-pinned branch. But they all share one account substrate — one ECR, one KMS key, one env-registry, one TEE host launch template, one set of IAM roles. Keeping that shared infrastructure here lets the per-version deploy concern itself only with per-version work.

## Deploy stages

| Stage                         | What                                                                                                     | Where                                        | Cadence                                    |
| ----------------------------- | -------------------------------------------------------------------------------------------------------- | -------------------------------------------- | ------------------------------------------ |
| Account bootstrap             | State backend, IAM, KMS, ECR, registry, static sites, secret slots, TEE host launch template, shared SSM | `bootstrap/` (Terraform)                     | Once per account, hand-applied (SSO Admin) |
| Shared L1 deploy              | `OxideTestERC20` (+ cert manager / validator); writes addresses to SSM                                   | `shared-l1/` (forge), `scripts/shared-l1.sh` | Once per account, hand-run                 |
| Per-version tuple deploy      | Verifiers + portal (forge), L2 token (aztec.js), enclave + registration, registry update                 | `deploy/deploy`, version branch              | Per version                                |

The cross-boundary contract is **SSM + the env-registry**, one-way: a version
reads the shared handles the account bootstrap wrote, and writes its own
per-version outputs back.

## Layout

```
bootstrap.sh               # top-level BUILD bootstrap — fans out to the subprojects below
                           #   (build/format/test/clean-lite).
bootstrap/                 # the consolidated account bootstrap (Terraform root)
  *.tf                     # state backend, account baseline, KMS, IAM, ECR, registry,
                           #   static sites, secrets, host launch template, shared SSM
  backend.s3.tf.disabled   # S3 backend, activated after the first local apply
  envs/<env>.tfvars        # per-env inputs (account id, key pair name)
shared-l1/                 # the shared, version-independent L1 contracts (forge)
  src/oxide/**             # token, cert manager / validator forks
  src/registry/**          # name-resolution Registry + generated Honk resolver verifier
  script/DeploySharedL1.s.sol
  lib/nitro-validator/     # submodule: @nitro-validator/* + nested @solarity/*
  bootstrap.sh             # forge deps + build / format / test
noir-projects/             # noir circuits (resolver_circuit, oxide_lib, publisher_contract)
  bootstrap.sh
yarn-project/              # TypeScript workspaces (resolver-lib, resolver-proof,
  bootstrap.sh             #   l1-contracts, end-to-end)
modules/                   # reusable modules (most copied from oxide/terraform)
  oxide-account  oxide-ecr  secure-bucket  static-site
  secrets  ssm-params  github-oidc
  tee-host-template        # launch template + SG + host role (no running instance)
  deploy-role              # scoped per-version-deploy OIDC role + permissions boundary
scripts/
  bootstrap.sh             # hand-run the account bootstrap (plan + apply + state migration)
  seed-secrets.sh          # seed the out-of-band secret values + env-registry object
  shared-l1.sh             # hand-run the shared L1 deploy (broadcast + verify + SSM)
```

CI lives at the repo root: `.github/workflows/infra-bootstrap.yml` (plan-only,
oxide-ci-readonly; apply is hand-run, local),
`.github/workflows/infra-shared-l1.yml` (forge fmt + build + test for shared-l1,
no AWS; deploy is hand-run, local), and
`.github/workflows/infra-{format,lint,jest,e2e}.yml` (prettier + nargo fmt,
eslint, TS unit tests, and the registry e2e for the noir / yarn subprojects).

## IAM model

The bootstrap mutates IAM, so it is applied **by hand** by an SSO Admin (a human, MFA-gated, short-lived session), never by a workflow.

The bootstrap mints a GitHub OIDC provider and two roles, both non-admin:

- **`oxide-deploy`** — the scoped per-version-deploy role assumed by the deploy workflow. It can push images, launch a TEE host from the shared launch template (`RunInstances` + a scoped `iam:PassRole`), drive it over SSM, read the deployer key, and sync the registry — but a **permissions boundary denies every IAM-write action**, so a deploy can never mint or widen a role.
- **`oxide-ci-readonly`** — read-only. Used by the plan-only infra CI; it can produce a `terraform plan` but never apply.

## Getting started

Per account, in order:

1. **Account bootstrap** — first-time bring-up, state migration, secret seeding, and plan-only CI setup are in [`bootstrap/README.md`](bootstrap/README.md).
2. **Shared L1 deploy** — stand up the version-independent L1 contracts and publish their SSM handles; see [`shared-l1/README.md`](shared-l1/README.md) (`scripts/shared-l1.sh`).
3. **Per-version deploy** — run via `deploy/deploy` from a version branch; it reads the shared handles from SSM and deploys its own `(portal, L2 token, enclave)` tuple.
