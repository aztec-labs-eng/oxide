# oxide-infra

The shared-infra subsystem of the oxide monorepo: the version-independent AWS substrate every oxide version deploys onto. The protocol itself — the portal, TEE registration, the refund flows — lives at the repo root (see [../engineering-design-docs/oxide.md](../engineering-design-docs/oxide.md)); this subtree only provisions the account-level resources those protocol contracts run on, one AWS account per environment (`dev` exists; `staging` / `prod` are yet to be created).

This directory owns the **run-once-per-account** concerns so that the per-version deploy (the `yarn-project/`, `l1-contracts/`, and `noir-projects/` trees at the repo root) does only per-version work and reads shared handles from SSM.

Each oxide version gets its own `(L1 portal, L2 token, enclave)` tuple, deployed from a version-pinned branch. But they all share one account substrate — one ECR, one KMS key, one env manifest, one TEE host role, one TEE fleet substrate (private subnets + NAT, baked host AMI, EIF bucket, ECS cluster, Cloud Map namespace, fleet IAM), one set of IAM roles. Keeping that shared infrastructure here lets the per-version deploy concern itself only with per-version work.

## Deploy stages

| Stage                    | What                                                                                                                                          | Where                                           | Cadence                                    |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- | ------------------------------------------ |
| Account bootstrap        | State backend, IAM, KMS, ECR, registry, static sites, secret slots, TEE host role, TEE fleet substrate (incl. the baked host AMI), shared SSM | `protocol/bootstrap/` (Terraform)               | Once per account, hand-applied (SSO Admin) |
| Core contracts           | `TestERC20` (+ cert manager / validator); writes addresses to SSM                                                                             | `l1-contracts/` (forge), `oxide protocol contracts` | Once per account, hand-run              |
| Per-version tuple deploy | Verifiers + portal (forge), L2 token (aztec.js), enclave + registration, manifest update                                                      | `oxide protocol deploy`, version branch             | Per version                                |

The cross-boundary contract is **SSM + the env manifest**, one-way: a version
reads the shared handles the account bootstrap wrote, and writes its own
per-version outputs back.

## Layout

This `infra/` tree holds only the account-level Terraform + ops scripts. The L1 contracts
(incl. the version-independent token / cert-manager / validator, deployed by `DeployOxide.s.sol`'s `deployVersionIndependentContracts()` entrypoint),
the noir circuits, and the TypeScript workspaces all live at the repo root (`l1-contracts/`,
`noir-projects/`, `yarn-project/`), built by the repo-root `bootstrap.sh`.

| Directory | Scope |
| --- | --- |
| `protocol/` | Protocol bootstrap and per-version fleet |
| `resolver/` | Resolver bootstrap and per-environment services |
| `relayer/` | Relayer bootstrap and per-version instance |
| `substrate/` | Durable account-level AMI pipelines and publishing guide |
| `modules/` | Shared Terraform modules |

Each deployable owns a `deploy.yaml`, bootstrap root, state prefix, and deploy role.

Pre-build shell targets live in `deploy/`; `./oxide` is the supported operator entrypoint.

CI lives at the repo root: `.github/workflows/infra-bootstrap.yml` (plan-only,
oxide-ci-readonly; apply is hand-run, local), `.github/workflows/infra-roots.yml`
(fmt + validate for the three deploy-applied Terraform roots), and
`.github/workflows/ci-{format,lint,jest,e2e}.yml` (prettier + nargo fmt,
eslint, TS unit tests, and the registry e2e for the noir / yarn subprojects).

## IAM model

The bootstrap mutates IAM, so it is applied **by hand** by an SSO Admin (a human, MFA-gated, short-lived session), never by a workflow.

The account OIDC provider is owned elsewhere. Bootstrap creates four non-admin roles:

- `oxide-deploy`: protocol artifacts, fleets, hosts, state, and manifest.
- `oxide-resolver-deploy`: resolver images, services, state, and scoped protocol reads.
- `oxide-relayer-deploy`: relayer image, host, state, and scoped protocol reads.
- `oxide-ci-readonly`: plan-only infrastructure access.

Permissions boundaries deny IAM, Organizations, and account mutation.

## Getting started

Per account, in order:

1. Bootstrap the protocol, resolver, and relayer trees.
2. Seed secrets and deploy core contracts.
3. Deploy a version, then cut the resolver over to it.
