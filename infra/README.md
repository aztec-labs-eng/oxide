# oxide-infra

The shared-infra subsystem of the oxide monorepo: the version-independent AWS substrate every oxide version deploys onto. The protocol itself — the portal, TEE registration, the refund flows — lives at the repo root (see [../engineering-design-docs/oxide.md](../engineering-design-docs/oxide.md)); this subtree only provisions the account-level resources those protocol contracts run on, one AWS account per environment (`dev` exists; `staging` / `prod` are yet to be created).

This directory owns the **run-once-per-account** concerns so that the per-version deploy (the `yarn-project/`, `l1-contracts/`, and `noir-projects/` trees at the repo root) does only per-version work and reads shared handles from SSM.

Each oxide version gets its own `(L1 portal, L2 token, enclave)` tuple, deployed from a version-pinned branch. But they all share one account substrate — one ECR, one KMS key, one deployment-env manifest, one TEE host role, one TEE fleet substrate (private subnets + NAT, baked host AMI, EIF bucket, ECS cluster, Cloud Map namespace, fleet IAM), one set of IAM roles. Keeping that shared infrastructure here lets the per-version deploy concern itself only with per-version work.

## Deploy stages

| Stage                    | What                                                                                                                                          | Where                                           | Cadence                                    |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- | ------------------------------------------ |
| Account bootstrap        | State backend, IAM, KMS, ECR, the deployment-env manifest site, secret slots, TEE host role, TEE fleet substrate (incl. the baked host AMI), shared SSM | `bootstrap/` (Terraform)                        | Once per account, hand-applied (SSO Admin) |
| Shared L1 deploy         | `TestERC20` (+ cert manager / validator); writes addresses to SSM                                                                             | `l1-contracts/` (forge), `scripts/shared-l1.sh` | Once per account, hand-run                 |
| Per-version tuple deploy | Verifiers + portal (forge), L2 token (aztec.js), enclave + registration, registry update                                                      | `deploy/deploy`, version branch                 | Per version                                |

The cross-boundary contract is **SSM + the deployment-env manifest**, one-way: a version
reads the shared handles the account bootstrap wrote, and writes its own
per-version outputs back.

## Layout

This `infra/` tree holds only the account-level Terraform + ops scripts. The L1 contracts
(incl. the version-independent token / cert-manager / validator, deployed by `DeployOxide.s.sol`'s `deployVersionIndependentContracts()` entrypoint),
the noir circuits, and the TypeScript workspaces all live at the repo root (`l1-contracts/`,
`noir-projects/`, `yarn-project/`), built by the repo-root `bootstrap.sh`.

```
bootstrap/                 # the account bootstrap (Terraform root)
  *.tf                     # state backend, account baseline, KMS, IAM, ECR, the
                           #   deployment-env manifest site, secrets, host role,
                           #   tee-fleet substrate, shared SSM
  backend.s3.tf.disabled   # S3 backend, activated after the first local apply
  deployment-envs/<deployment-env>.tfvars        # per-deployment-env inputs (account id, key pair name)
modules/                   # reusable modules (most copied from oxide/terraform)
  oxide-account  oxide-ecr  secure-bucket  static-site
  secrets  ssm-params  github-oidc  kms-key
  tee-host-role            # host IAM role + instance profile every fleet host runs under
  tee-fleet                # fleet substrate: private subnets + NAT, baked host AMI (Image Builder),
                           #   EIF bucket, ECS cluster, Cloud Map namespace, fleet IAM,
                           #   SGs (incl. the TEE hosts' only ingress)
  otel-collector           # the env's private OTel collector: Fargate task + Cloud Map private DNS,
                           #   forwards OTLP metrics to CloudWatch (awsemf), missing-heartbeat alarm
  deploy-role              # scoped per-version-deploy OIDC role + permissions boundary
scripts/
  bootstrap.sh             # hand-run the account bootstrap (plan + apply + state migration)
  seed-secrets.sh          # seed the out-of-band secret values + deployment-env manifest object
  shared-l1.sh             # hand-run the shared L1 deploy (broadcast + verify + SSM)
```

CI lives at the repo root: `.github/workflows/infra-bootstrap.yml` (plan-only,
oxide-ci-readonly; apply is hand-run, local),
`.github/workflows/infra-shared-l1.yml` (forge fmt + build + test for shared-l1,
no AWS; deploy is hand-run, local), and
`.github/workflows/infra-{format,lint,jest,e2e}.yml` (prettier + nargo fmt,
eslint, TS unit tests, and the registry e2e for the noir / yarn subprojects).

## Alarm drills

Terraform proves that an alarm exists. It does not prove that the alarm watches anything. Each sanctions alarm selects its metric with a Metrics Insights query or a log metric filter, and a wrong metric name or a wrong dimension set returns an empty result, not an error, so `terraform plan` and `terraform validate` both pass. Three of the five treat missing data as not breaching, so a wrong selection reports a compliance control as healthy for ever.

Run [`scripts/alarm-drill.sh`](scripts/alarm-drill.sh) to close that gap. Its `bind` step is read-only and safe at any time; its `fire` and `notify` steps write real datapoints and send real notifications.

```bash
AWS_PROFILE=<sso admin profile> infra/scripts/alarm-drill.sh --deployment-env staging --step bind
```

Record each run and its result. The `notify` step needs a named person who is not the author to confirm that the Slack message arrived.

## IAM model

The bootstrap mutates IAM, so it is applied **by hand** by an SSO Admin (a human, MFA-gated, short-lived session), never by a workflow.

The bootstrap mints a GitHub OIDC provider and two roles, both non-admin:

- **`oxide-deploy`** — the scoped per-version-deploy role assumed by the deploy workflow. It can push images, upload EIF artifacts, stand up a version's TEE fleet (ASG + ALB + router service + registrar Lambda, with `iam:PassRole` scoped to the pre-minted fleet roles), launch relayer/service hosts from the shared launch templates, drive hosts over SSM, read the deployer key, and sync the registry — but a **permissions boundary denies every IAM-write action** (`iam:CreateServiceLinkedRole` for ecs/elb/autoscaling being the one deliberate exception), so a deploy can never mint or widen a role.
- **`oxide-ci-readonly`** — read-only. Used by the plan-only infra CI; it can produce a `terraform plan` but never apply.

## Getting started

Per account, in order:

1. **Account bootstrap** — first-time bring-up, state migration, secret seeding, and plan-only CI setup are in [`bootstrap/README.md`](bootstrap/README.md).
2. **Shared L1 deploy** — stand up the version-independent L1 contracts and publish their SSM handles; see the header of [`scripts/shared-l1.sh`](scripts/shared-l1.sh).
3. **Per-version deploy** — run via `deploy/deploy` from a version branch; it reads the shared handles from SSM and deploys its own `(portal, L2 token, enclave)` tuple.
