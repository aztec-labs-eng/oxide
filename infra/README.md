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

## CI workflows (Phase 1)

Every PR triggers the workflows under `.github/workflows/ci-*.yml`. They share two conventions enforced by `_meta/lint-workflows.yml`: a top-level `permissions:` block (start at `read-all`, widen per-job) and `concurrency: cancel-in-progress: true` keyed on `github.ref` (so a force-push aborts the prior run instead of queueing).

| Workflow | Job name(s) (check names) | Required? | Notes |
|----------|---------------------------|-----------|-------|
| `ci-format` | `forge fmt --check`, `prettier --check (yarn-project)`, `nargo fmt --check (noir-projects)`, `terraform fmt --check` | yes | Per-toolchain jobs in parallel. |
| `ci-lint` | `lint @oxide/* workspaces` | yes | Single job; runs full `./bootstrap.sh` then loops `yarn workspace … run lint`. ~5–8 min cold. |
| `ci-jest` | `jest @oxide/* workspaces with a \`test\` script` | yes | Sequential per workspace; lcov uploaded as a 7-day artifact. |
| `ci-forge` | `forge test + coverage (l1-contracts)` | yes | Two gates in one job: `forge test -vvv` for correctness (no instrumentation, gas guards intact) + `forge coverage --report lcov` gated at 80% on `src/oxide/**`. |
| `ci-noir` | `noir check + test` | yes (when present) | Path-filtered to `noir-projects/**`. The `ci-required` umbrella treats absence-on-SHA as a non-blocking skip. |
| `ci-e2e` | `@oxide/end-to-end e2e suite` | **no — informational** | `continue-on-error: true` while we're on `ubuntu-latest`. devops.md §1.5 IMPROVE will move it to a larger runner and drop `continue-on-error`. |
| `gitleaks` | `gitleaks scan` | yes | Secret scanner; license seeded in repo secrets. |
| `_meta/lint-workflows` | `actionlint`, `top-level permissions declared` | yes (when present) | Path-filtered to `.github/workflows/**`. |
| `ci-required` | `ci-required` | **yes** | Umbrella; polls every check above and goes green only when all required ones do (or are validly skipped). |

### Version pins

All workflows that touch forge or the Aztec toolchain pin a single version pair:

- `AZTEC_VERSION = 4.3.0-nightly.20260513` (matches `yarn-project/*/package.json` and the `tag = "v4.3.0-nightly.20260513"` in `noir-projects/*/Nargo.toml`).
- `foundry-rs/foundry-toolchain@v1` with `version: v1.4.1` (matches the foundry bundled by that aztec nightly — see `install.aztec-labs.com/<v>/versions`).

Bump the aztec version everywhere it appears in one PR (workspace deps + Nargo.toml tags + workflow `env.AZTEC_VERSION`), then update the foundry pin to whatever the new nightly's `versions` file specifies. The `aztec-toolchain-${{ runner.os }}-${{ env.AZTEC_VERSION }}` cache key invalidates automatically.

### Branch protection on `main`

Configure in *Settings → Branches → Branch protection rules* for `main`:

1. **Require a pull request before merging** — on. *Require approvals: 1*.
2. **Require status checks to pass before merging** — on. *Require branches to be up to date before merging* — on.
3. Required status checks (paste these names exactly; they're the check-run names from the table above):
   - `ci-required` — the umbrella, the single one operators should treat as the merge gate.
   - `forge fmt --check`
   - `prettier --check (yarn-project)`
   - `nargo fmt --check (noir-projects)`
   - `terraform fmt --check`
   - `lint @oxide/* workspaces`
   - `jest @oxide/* workspaces with a \`test\` script`
   - `forge test + coverage (l1-contracts)`
   - `gitleaks scan`
   - **Do not** add: `noir check + test`, `actionlint`, `top-level permissions declared` (they're path-filtered; absence on a SHA is valid and `ci-required` handles that).
   - **Do not** add: `@oxide/end-to-end e2e suite` (informational until larger runners — `ci-required` doesn't gate on it).
4. **Require conversation resolution before merging** — on.
5. **Do not allow bypassing the above settings** — on (admins included; force exceptions through emergency runbooks, not by toggling this off).

Once `ci-required` has been stable for ~2 weeks of merged PRs, the individual checks can be removed from the required list and `ci-required` alone left as the merge gate. Until then, listing both buys redundancy if the umbrella's polling logic regresses.

### `[skip-changeset]` (Phase 1.10) and `[skip-design]` (devops.md §1.9)

Not wired in this batch. The local Stop hook already enforces these and a CI gate is planned later — leaving them out keeps the umbrella simple.

## Common operations

- Format Terraform: `./bootstrap.sh format` (forwards to `terraform fmt -recursive terraform`).
- Format + validate (CI mode): `./bootstrap.sh format --check`.
- Run plan-shape tests: `bats terraform/test/*.bats`.
- Run hook tests: `bats .claude/hooks/test/*.bats`.
