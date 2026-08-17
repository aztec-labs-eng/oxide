# oxide-infra

The shared-infra subsystem of the oxide monorepo: the version-independent AWS substrate every oxide version deploys onto. The protocol itself — the portal, TEE registration, the refund flows — lives at the repo root (see [../engineering-design-docs/oxide.md](../engineering-design-docs/oxide.md)); this subtree only provisions the account-level resources those protocol contracts run on, one AWS account per environment (`dev` exists; `staging` / `prod` are yet to be created).

This directory owns the **run-once-per-account** concerns so that the per-version deploy (the `yarn-project/`, `l1-contracts/`, and `noir-projects/` trees at the repo root) does only per-version work and reads shared handles from SSM.

Each oxide version gets its own `(L1 portal, L2 token, enclave)` tuple, deployed from a version-pinned branch. But they all share one account substrate — one ECR, one KMS key, one env manifest, one TEE host role, one TEE fleet substrate (private subnets + NAT, baked host AMI, EIF bucket, ECS cluster, Cloud Map namespace, fleet IAM), one set of IAM roles. Keeping that shared infrastructure here lets the per-version deploy concern itself only with per-version work.

## Deploy stages

| Stage                    | What                                                                                                                                          | Where                                           | Cadence                                    |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- | ------------------------------------------ |
| Account bootstrap        | State backend, IAM, KMS, ECR, registry, static sites, secret slots, TEE host role, TEE fleet substrate (incl. the baked host AMI), shared SSM | `oxide/bootstrap/` (Terraform)                  | Once per account, hand-applied (SSO Admin) |
| Core contracts           | `TestERC20` (+ cert manager / validator); writes addresses to SSM                                                                             | `l1-contracts/` (forge), `deploy/contracts.sh` | Once per account, hand-run                 |
| Per-version tuple deploy | Verifiers + portal (forge), L2 token (aztec.js), enclave + registration, manifest update                                                      | `oxide version deploy`, version branch             | Per version                                |

The cross-boundary contract is **SSM + the env manifest**, one-way: a version
reads the shared handles the account bootstrap wrote, and writes its own
per-version outputs back.

## Layout

This `infra/` tree holds only the account-level Terraform + ops scripts. The L1 contracts
(incl. the version-independent token / cert-manager / validator, deployed by `DeployOxide.s.sol`'s `deployVersionIndependentContracts()` entrypoint),
the noir circuits, and the TypeScript workspaces all live at the repo root (`l1-contracts/`,
`noir-projects/`, `yarn-project/`), built by the repo-root `bootstrap.sh`.

Three deployables, one directory each. Every directory holds the same three things: its own
`envs.json` (account + region per env), a `bootstrap/` applied by hand under an admin session, and a
deploy-time root applied by its own deploy. The `envs.json` files are replicas today, because all
three layers share one AWS account per env; splitting an account is a data edit in one of them.

```
oxide/                     # the protocol
  envs.json
  bootstrap/               #   eight Terraform roots, dependency-ordered
    stacks/<wave-root>/    #   independent S3 state per root
    envs/<env>.tfvars      #   per-env inputs (chain id, budget, fleet toggles)
  version/                 #   per (env, version): the TEE fleet. Applied by `oxide version deploy`
resolver/                  # the resolver + account-service — its own CMK, deploy role, ECR, VPC,
  envs.json                #   stores, grants and state
  bootstrap/
    stacks/<wave-root>/    #   00-core 10-network 20-edge 20-data 30-access
    envs/<env>.tfvars
  services/                #   per env: the gateway function + the service host instance. Applied by
                           #   `oxide resolver services` once the service images exist
relayer/                   # the relayer — its own CMK, deploy role, ECR, grants and state
  envs.json
  bootstrap/               #   ONE FLAT ROOT per env: CMK, ECR, deploy role, host substrate, grants
  (root)                   #   per (env, version): one instance, applied by `oxide relayer stage`
modules/                   # shared by all three trees; never forked
  oxide-account  oxide-ecr  secure-bucket  static-site
  secrets  ssm-params  github-oidc  kms-key
  tee-host-role            # host IAM role + instance profile every fleet host runs under
  tee-fleet                # fleet substrate: private subnets + NAT, baked host AMI (Image Builder),
                           #   EIF bucket, ECS cluster, Cloud Map namespace, fleet IAM,
                           #   SGs (incl. the TEE hosts' only ingress)
  otel-collector           # the env's private OTel collector: Fargate task + Cloud Map private DNS,
                           #   forwards OTLP metrics to CloudWatch (awsemf), missing-heartbeat alarm
  deploy-role              # scoped per-version-deploy OIDC role + permissions boundary
```

Every hand-run entrypoint lives in `deploy/`, in the order an account is brought up:
`deploy/bootstrap.sh` (apply/destroy coordinator, dependency waves) → `deploy/secrets.sh`
(out-of-band secrets + the manifest object) → `deploy/contracts.sh` (the core L1 contracts:
broadcast + verify + SSM). Their shared helpers are in `deploy/util/`.

CI lives at the repo root: `.github/workflows/infra-bootstrap.yml` (plan-only,
oxide-ci-readonly; apply is hand-run, local), `.github/workflows/infra-roots.yml`
(fmt + validate for the three deploy-applied Terraform roots), and
`.github/workflows/ci-{format,lint,jest,e2e}.yml` (prettier + nargo fmt,
eslint, TS unit tests, and the registry e2e for the noir / yarn subprojects).

## IAM model

The bootstrap mutates IAM, so it is applied **by hand** by an SSO Admin (a human, MFA-gated, short-lived session), never by a workflow.

The bootstraps mint no OIDC provider — that is an account singleton owned elsewhere — and four non-admin roles between them:

- **`oxide-resolver-deploy`** — the resolver's, minted by its own bootstrap with its own boundary and granted in that tree's `30-access`. Scoped to the two service images, the resolver CMK, its SSM and secret prefixes, its state prefix, the gateway function, the service host and the registration UI, plus named reads of the protocol facts it takes as inputs and one named write into oxide's env manifest.
- **`oxide-relayer-deploy`** — the relayer's, minted by its own flat bootstrap with its own boundary and its grants in that same root. Scoped to the relayer's image, CMK, state and hosts, plus named reads of the protocol facts it takes as inputs.
- **`oxide-deploy`** — the scoped per-version-deploy role assumed by the deploy workflow. It can push images, upload EIF artifacts, stand up a version's TEE fleet (ASG + ALB + router service + registrar Lambda, with `iam:PassRole` scoped to the pre-minted fleet roles), drive TEE hosts over SSM, read the deployer key, and sync the env manifest — but a **permissions boundary denies every IAM-write action** (`iam:CreateServiceLinkedRole` for ecs/elb/autoscaling being the one deliberate exception), so a deploy can never mint or widen a role.
- **`oxide-ci-readonly`** — read-only. Used by the plan-only infra CI; it can produce a `terraform plan` but never apply.

## Getting started

Per account, in order:

1. **Account bootstrap** — first-time bring-up, split-state orchestration, secret seeding, and plan-only CI setup are in [`oxide/bootstrap/README.md`](oxide/bootstrap/README.md). The resolver's tree is in [`resolver/bootstrap/README.md`](resolver/bootstrap/README.md) and the relayer's in [`relayer/bootstrap/README.md`](relayer/bootstrap/README.md); either one carries the order the three are applied in.
2. **Core contracts** — stand up the version-independent L1 contracts and publish their SSM handles; see the header of [`deploy/contracts.sh`](../deploy/contracts.sh).
3. **Per-version deploy** — run via `oxide version deploy` from a version branch; it reads the shared handles from SSM and deploys its own `(portal, L2 token, enclave)` tuple. It goes live only when `oxide resolver cutover` points the resolver at it.
