# Oxide DevOps Plan

> Status: dev-only scope. A single `dev-*` tag on `main` redeploys the full dev environment (contracts, EIF, services, infra). Staging and production are deferred to a future revision of this plan.
> Methodology: every implementation phase below is structured as a TDD loop (RED → GREEN → IMPROVE → VERIFY). Coverage gate is 80% for all new TS / Solidity / IaC code we introduce, matching `~/.claude/rules/common/testing.md`. Infra tests are real tests (`terraform plan` snapshot + JSON-parse assertions, tflint / tfsec / Checkov, OPA/Conftest policy bundles, terratest-style integration, smoke).

---

## NOTE TO CLAUDE

NEVER INCLUDE MENTION OF THIS DOCUMENT OR ITS PHASES IN THE CODE YOU CREATE.

THIS DOC IS TEMPORARY.

## 0. Goals (verbatim from the request, scoped to this revision)

The full goal set covers release engineering, HA, dashboarding, and operations (TEE registration, predicate docs, multisig, freeze). This revision delivers them **for the dev environment only**. Concretely:

1. **Release engineering (dev).** A `dev-*` tag on `main` deploys every artifact — contracts (L1 + L2), EIF, proxy, libs, scripts, UIs, infra — to the dev environment. PR validation gates merging into `main`. Cancelled / concurrent deployments handled.
2. **Operability (dev).** A CloudWatch dashboard for the dev environment, a publicly accessible TEE registration UI pointed at the dev portal, and a publicly accessible predicate docs site for the dev portal.

Staging + production high availability, multisig establishment, freeze runbooks, and production cutover are explicitly **out of scope** for this revision and are tracked in §7 as a deferred stub.

---

## 1. Current state inventory

### 1.1 Code surface (from `DESIGN.md` + repo walk)

| Domain                      | Path                                                                                | Stack                                                     | Build                                               |
| --------------------------- | ----------------------------------------------------------------------------------- | --------------------------------------------------------- | --------------------------------------------------- |
| L1 contracts                | `l1-contracts/src/oxide/`                                                           | Solidity + Foundry, oxide-forked NitroValidator submodule | `forge`                                             |
| L2 contracts                | `noir-projects/asserted_token_contract`, `noir-projects/asserted_token_escape_door` | Noir + Aztec.nr                                           | `nargo` + `bb`                                      |
| TEE enclave runtime         | `yarn-project/tee-enclave`                                                          | TS Node 24 inside Nitro EIF                               | `tsc` + `enclave/build.sh` (Docker → EIF)           |
| TEE proxy                   | `yarn-project/tee-proxy`                                                            | TS Node 24, zero-runtime-dep                              | `tsc`, tarball                                      |
| TEE attestation lib         | `yarn-project/tee-attestation`                                                      | TS                                                        | `tsc`                                               |
| TEE protocol lib            | `yarn-project/tee`                                                                  | TS                                                        | `tsc`                                               |
| Client SDK                  | `yarn-project/oxide-client`                                                         | TS                                                        | `tsc`                                               |
| Escape door circuit binding | `yarn-project/escape-door-proof`                                                    | TS + `bb.js`                                              | `tsc`                                               |
| TS L1 bindings              | `yarn-project/l1-contracts`                                                         | TS (codegen from forge `out/`)                            | `yarn generate` + `tsc`                             |
| Local TEE harness           | `yarn-project/tee-local`                                                            | TS                                                        | `tsc`                                               |
| Ops/deploy scripts          | `yarn-project/scripts`                                                              | TS CLI                                                    | `tsc`                                               |
| E2E suite                   | `yarn-project/end-to-end-oxide`                                                     | Jest, real anvil + real sandbox                           | `jest --runInBand --forceExit --testTimeout=300000` |
| Host infra                  | `enclave/aws/stack.yaml`                                                            | CloudFormation                                            | `aws cloudformation deploy`                         |
| Host bootstrap              | `enclave/aws/deploy.sh`                                                             | bash + ssh                                                | manual invocation                                   |
| Systemd units               | `enclave/systemd/*.service`                                                         | systemd                                                   | `scp` + `systemctl`                                 |
| Top-level glue              | `bootstrap.sh`, sub-`bootstrap.sh`                                                  | bash                                                      | `./bootstrap.sh [format                             | clean | clean-lite]` |

### 1.2 What already exists

- Forge unit + integration tests for every TEEPortal entrypoint (incl. `TEEPortal.registerTee.realNitro.t.sol` against a captured production COSE doc).
- Two big jest E2E suites (`e2e_oxide_bridge`, `e2e_oxide_escape`) that boot real anvil + Aztec sandbox, exercise the full deposit/transfer/withdraw/freeze/forced-exit lifecycle with a real Noir escape-door proof.
- Formatter/linter chains under `bootstrap.sh format [--check]` for noir / solidity / TS.
- A single-instance CloudFormation stack and a hand-driven `enclave/aws/deploy.sh` that builds the EIF locally, ships it via `docker save | ssh docker load`, and reboots the box.
- Bridge deploy script (`yarn workspace @oxide/scripts deploy:bridge`) that deploys the L1 + L2 contract set against an arbitrary chain.
- Enclave registration script (`yarn workspace @oxide/scripts deploy:register-enclave`) that walks the 4-stage TEE registration pipeline and consumes the L1→L2 mirror message on L2.

### 1.3 What's missing relative to the dev-scope goals

| Goal                       | Gap                                                                                                                                                                                                                                          |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CI                         | No `.github/` directory at plan inception. Phase 1 stands up the full PR validation matrix (`forge test`, `jest`, `format --check`, `lint`, `nargo test`, design-sync gate). Partly landed already as part of the in-flight Phase 0/1 work. |
| Dev CD                     | No deploy automation. `enclave/aws/deploy.sh` is dev-box-only and entirely manual. The bridge / contract deploys are one-shot manual.                                                                                                       |
| Dev EIF build              | No reproducible EIF build in CI. No measurement attestation chain (we don't sign or publish `measurements.json`).                                                                                                                            |
| Dev dashboard              | None. CloudWatch is unused beyond default EC2 metrics.                                                                                                                                                                                       |
| Public TEE registration UI | The registration *flow* exists as a TS CLI; nothing is publicly hosted.                                                                                                                                                                      |
| Public predicate docs      | DESIGN.md describes `IPredicate.verify` but no public site documents the deployed predicate for the dev portal.                                                                                                                              |

Items deferred to the staging/prod revision (not addressed here): production HA, multi-AZ fleets, multisig owner, freeze runbook, production cutover.

### 1.4 Constraints we must respect

These are non-negotiable; every decision below is bounded by them.

- **PCR0 reproducibility.** Any change to a file under §1.5 below changes PCR0. Reproducibility of the EIF in CI is therefore a *correctness* property, not a nice-to-have: a non-reproducible build means the published PCR0 is meaningless because no third party can re-derive it.
- **No `@aztec/*` on the operator host.** Stated in `enclave/aws/README.md` and asserted in the deploy script. Hosting decisions cannot drag aztec deps onto the host.
- **Bridge identity is baked into PCR0** via `enclave/Dockerfile` ARGs (`PORTAL_ADDRESS`, `L1_CHAIN_ID`, `L2_TOKEN_ADDRESS`, `ROLLUP_VERSION`). Distinct bridges (incl. testnet vs mainnet) ⇒ distinct EIFs ⇒ distinct PCR0s. The dev tag deploy fans the EIF build out per-dev-portal-context.
- **L1 contracts are immutable once deployed.** The portal has no upgrade proxy. "Redeploying" the dev environment means deploying a fresh portal at a fresh address; clients pick up the new address from the env registry (§3, D11).
- **Wire to the enclave is HPKE-sealed past `getAttestation`.** Any LB / WAF / proxy in front of the public HTTP endpoint must pass POST bodies opaquely. No body-rewriting filters, no JSON-parsing WAFs that "look inside".
- **The constant bridge secret** lives in three places that must stay in sync. CI must reject a PR that desyncs them — the existing `yarn-project/tee/src/types.test.ts` is the gate; we just have to run it.
- **Hugepage reservation requires a fresh reboot** of the EC2 host on every EIF deploy (`enclave/aws/deploy.sh` already enforces this). Any orchestration we put around it must preserve that.

### 1.5 Design-relevant paths (mirror of `.claude/hooks/check_design.sh` + `CLAUDE.md`)

Changes under any of these change protocol behavior and therefore (potentially) PCR0 too:

```
l1-contracts/src/oxide/**
noir-projects/**
yarn-project/tee/**
yarn-project/oxide-client/**
yarn-project/tee-enclave/**
yarn-project/tee-local/**
yarn-project/tee-attestation/**
yarn-project/tee-proxy/**
enclave/**
```

CI treats any PR touching the first eight as a candidate for a new TEE measurement; the dev tag-deploy always rebuilds the EIF regardless, since it's the artifact that ships.

---

## 2. Environments and accounts

Only the dev environment is in scope for this revision.

| Env       | L1                    | L2            | Predicate              | TEE deployment                                                      | Owner of state-changing keys | Purpose             |
| --------- | --------------------- | ------------- | ---------------------- | ------------------------------------------------------------------- | ---------------------------- | ------------------- |
| `local`   | anvil + local sandbox | local sandbox | `MockPredicate(true)`  | `tee-local` in-process or local Docker enclave                      | n/a                          | dev loop, e2e tests |
| `dev`     | Sepolia               | Aztec testnet | `MockPredicate(true)`  | single-AZ EC2 stack (single instance for this revision)             | dev EOA (hot key in SM)      | smoke-test bridge   |
| `staging` | TBD                   | TBD           | TBD                    | TBD                                                                 | TBD                          | future revision     |
| `prod`    | TBD                   | TBD           | TBD                    | TBD                                                                 | TBD                          | future revision     |

The `dev` environment lives in the existing `Aztec Enclave` AWS sub-account `694559095512` under aztec-labs' Organization (federated to Google Workspace via SAML through AWS IAM Identity Center). The account is **adopted in place as `oxide-dev`** rather than provisioned fresh, since it is already single-purpose-oxide. We do not touch the Org root, Identity Center, or org-level CloudTrail (`aztec-ca-sentinel` in `eu-west-2`) — those are aztec-labs-owned. Home region: `us-east-1`.

The Terraform `oxide-account/` module is account-id parameterized so staging/prod can be enrolled identically when the future revision lands.

---

## 3. Decisions to ratify (owner sign-off before Phase 0)

Each decision has a recommendation with rationale; flag any you'd override before we start.

- **D1. IaC tool: Terraform; oxide enrolls under aztec-labs' existing AWS Organization.** aztec-labs already runs Org `o-52h87hybly` (FeatureSet ALL, SCPs enabled), management account `278380418400` (`joe@aztec-labs.com`), federated to Google Workspace via SAML through AWS IAM Identity Center. The existing `Aztec Enclave` sub-account `694559095512` is currently single-purpose (only the `oxide-tee-test` CloudFormation rig from `enclave/aws/stack.yaml` + org-managed `StackSet-AWS-QuickSetup-SSM-*` glue) and is **adopted as `oxide-dev`** rather than asking Joe to provision a parallel account. Discovery showed `AdministratorAccess` on this account, no existing S3/DynamoDB/KMS/ECR/OIDC, region `us-east-1`. Oxide's `terraform/bootstrap/` module handles only the *workload-side*: state backend (S3 + DynamoDB + KMS in `oxide-dev`), per-account baseline tags + default encryption + observability role, and the GitHub OIDC provider/roles. Org root, OUs, Identity Center, and org-level CloudTrail (`aztec-ca-sentinel` in `eu-west-2`) are aztec-labs-owned and *not* in oxide's Terraform. Alternatives considered and rejected: AWS CDK (Node-runtime bootstrap dependency for an infra layer that should outlive any single language stack), raw CloudFormation (composition gets painful at scale, no `plan` ergonomics). **Phase 0 scope:** onboard `oxide-dev` only; staging/prod onboarding happens in the future revision via the same `terraform/modules/oxide-account/` module. State backend bootstrap: "local-state apply, then `terraform init -migrate-state` into S3" — inside the `oxide-dev` account. **The existing `oxide-tee-test` CFN stack stays running** until Phase 3 migrates it to Terraform via the behavior-equivalence test gate.
- **D2. CI provider: GitHub Actions.** The repo is on GitHub (per `gh` use in `~/.claude/rules`). Self-hosted runners only for the EIF reproducibility job (needs Nitro-capable hardware to run `nitro-cli build-enclave` and capture measurements). All other jobs on hosted runners. USER INPUT: Approved.
- **D3. CD trigger model: trunk + a dispatch-driven `dev-*` tag.** `main` is the only long-lived branch.
  - **PR validation:** every PR runs the full Phase 1 matrix (format, lint, jest, forge, e2e, noir, design-sync). `main` is protected on those checks.
  - **Tagging is a GHA workflow, not a manual `git tag`.** A `release-dev.yml` workflow with `workflow_dispatch` is the operator surface: inputs are an optional SHA (defaults to `main` HEAD), the workflow asserts the SHA is on `main` + CI-green, computes the next tag mechanically (`dev-YYYY.MM.DD[-N]` where `N` is the count of existing tags for today + 1), signs it, and pushes it. Tag naming is intentionally chronological and carries no semver semantics — the tag is a snapshot marker, not a release version. The deliberate act is "I want this SHA on dev", not "what version do I call it".
  - **Dev deploy:** the tag push triggers exactly one workflow, `cd-dev.yml`. That workflow deploys the **entire** dev environment for the tagged SHA: it `terraform apply`s the dev infra, builds + pushes the EIF (per the bridge context derived from the new dev portal address), publishes the libs to npm under the `dev` dist-tag with the Changesets-bumped version, pushes proxy + scripts images to ECR, syncs the registration UI + predicate docs to S3/CloudFront, deploys a fresh L1+L2 bridge to a portal address logged into the env registry, registers the freshly-built enclave against that portal, runs the post-deploy smoke, and emits a release note.
  - **Fresh contracts per tag.** Because portals are immutable, every `dev-*` tag deploys a *new* portal. Old dev portals are not torn down (they're testnet and cheap); a janitor cron prunes anything older than 14 days. The env registry (§3, D11) is the source of truth for "the current dev portal address".
  - **Open Version Packages PR.** `release-dev.yml` *warns* (does not block) if the Changesets-maintained "Version Packages" PR is open and unmerged. There are legit cases for deploying an infra-only or EIF-only SHA without rolling the libs; blocking would be wrong. If the operator wants the new lib versions captured in this deploy, they merge the Version Packages PR first and then dispatch.
  - **Why a workflow, not a `git tag` push.** Removes the "what version do I pick?" decision; keeps the tagging audit trail in GHA (who dispatched, with what SHA, when); lets the workflow gate on CI-green + SHA-on-main centrally rather than per-operator.
  - **Hotfixes** are forward-fix on `main` and re-dispatch (the next tag is just `dev-YYYY.MM.DD-2` later that day).
- **D4. Concurrency model.** GHA `concurrency: { group: deploy-dev, cancel-in-progress: false }` on `cd-dev.yml`. Half-applied infra change-sets are worse than queued ones. PR validation jobs use the GHA default `cancel-in-progress: true` so newer commits supersede older runs.
- **D5. Secret model: GitHub OIDC → AWS IAM role.** No long-lived AWS keys in GitHub. One role per pipeline boundary (read-only CI vs. deploy-dev) with least-privilege permission scoped to dev-account resources. Long-lived secrets only for things GitHub Actions cannot federate to (npm publish token).
- **D6. Container registry: ECR (dev only).** EIF images and proxy bundles are stored in the dev-account ECR with immutable tags `oxide-tee:${tag}-${pcr0_short}` and `oxide-tee-proxy:${tag}`. Cosign signing on push.
- **D7. Multisig vehicle: deferred.** For this revision the dev portal owner is the dev EOA (a hot key in AWS Secrets Manager — see D10). Real multisig establishment, signer set selection, and the freeze runbook are part of the staging/prod revision.
- **D8. Static hosting: CloudFront + S3 + ACM.** For the public dev TEE registration UI and the dev predicate docs site. Both are static; no SSR; client wallet (RainbowKit/wagmi) calls L1 directly.
- **D9. Observability backend: CloudWatch Metrics + Logs + Alarms** in the dev account. No separate observability account in this revision — broad access is fine for dev. Alarms route to a Slack channel; PagerDuty is a staging/prod concern.
- **D10. Wallet provider for L1 ops in CI: hot key in AWS Secrets Manager (dev only).** The `cd-dev.yml` workflow assumes the deploy role, reads the dev-deployer private key from Secrets Manager, and uses it to deploy the fresh bridge + transfer L2 setup. Acceptable because the dev portal carries no real value and is throwaway. Staging/prod will move to multisig-gated proposal flows in the future revision.
- **D11. Dev portal version mapping = env registry.** A `dev-*` tag produces a tuple `(portalAddress, pcr0, eifSha256, gitSha)` that's appended to a public JSON env registry at `s3://oxide-env-registry-dev/dev.json` behind CloudFront (one file, append-only, last-entry-wins for "current"). Verifiers fetch it, compare the listed `pcr0` against the on-chain `approvedPcr0` set on the listed `portalAddress`. The full per-portal `pcr0-registry.json` machinery (multisig-approved PCR0 set, build-provenance attestation signed by a builder key in KMS) is **deferred to the staging/prod revision** — for dev the registry entry is enough because there's exactly one approved PCR0 per dev portal, set at deploy time by the dev EOA.
- **D12. Versioning for npm-published libs: Changesets (slim scope).** Two workspaces publish to npm and benefit from real semver + CHANGELOGs: `@oxide/oxide-client` and `@oxide/tee-attestation`. They are versioned by [Changesets](https://github.com/changesets/changesets). PR author drops a `.changeset/<slug>.md` declaring the bump kind (`major`/`minor`/`patch`); a bot accumulates them into an open "Version Packages" PR that bumps `package.json`s and `CHANGELOG.md`s. The Version Packages PR is just a CHANGELOG/version-bump tool — it does **not** deploy. Deployment is still triggered by a `dev-*` tag (D3); the `publish-libs` job in `cd-dev.yml` reads the changeset-bumped version fields when it publishes. **Explicitly out of scope for Changesets:** every other workspace (proxy, scripts, infra, registration UI, predicate docs) and every consequential artifact (L1+L2 contracts, TEE EIF). Those are bundled into the `dev-*` tag and have no independent version. Claude hooks (`.claude/hooks/check_changesets.sh` + `suggest_changeset.sh`) enforce the workflow during agent sessions; see §3.5.

If any of D1–D12 are overruled, the phase tasks below shift accordingly but the phase structure stays the same.

---

## 3.5 Versioning for npm-published libs (slim scope)

This section details D12. Scope is exactly two libs: `@oxide/oxide-client` and `@oxide/tee-attestation`. No other workspace participates.

| Step                            | Actor                                          | Mechanism                                                                                       |
| ------------------------------- | ---------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Declare bump kind at PR time    | PR author (or Claude on author's behalf)       | `.changeset/<slug>.md` with `@oxide/<lib>: <major\|minor\|patch>` + one-line summary             |
| Lint that changeset exists      | CI gate (Phase 1) + Claude `Stop` hook         | Both fail if a lib path under §1.5 is touched without a matching changeset                       |
| Bump versions + write CHANGELOG | `changesets/action` bot                        | Maintains an open "Version Packages" PR that's always in sync with the queue                     |
| Publish to npm                  | `cd-dev.yml` `publish-libs` job                | Reads the bumped version field from each lib's `package.json` and runs `npm publish --tag dev`   |

The Claude hooks live in `.claude/hooks/check_changesets.sh` (`Stop` hook, blocking) and `.claude/hooks/suggest_changeset.sh` (`PostToolUse` hook on `Edit|Write`, informational). Both consume `.claude/hooks/routine_artifacts.tsv`, which lists exactly the two lib path prefixes. The corresponding CI workflow `ci-changesets.yml` uses the same table at PR time so authors see one consistent message across local + CI.

**Why hooks and not just CI.** The CI gate catches the missing changeset at PR time, but Claude has already returned to the user by then. The `Stop` hook catches it before Claude declares "done", which keeps the agent loop short. The `PostToolUse` nudge catches it even earlier — at the moment of edit, when Claude can act on it without re-deriving context. Both hooks together mean a typical Claude session that touches one of the two libs ends with the changeset already added and `yarn changeset status` clean.

**Out of scope for the gate.** Edits under `yarn-project/tee-proxy/`, `yarn-project/scripts/`, `terraform/`, `apps/registration-ui/`, `apps/predicate-docs/` do **not** require a changeset. These workspaces are bundled into the `dev-*` tag and have no independent version. Contracts and TEE source paths under §1.5 are also unaffected — they go through `check_design.sh` and the deploy workflow, not Changesets.

Tag protection: `dev-*` is the only release tag and is authored manually (D3). No per-artifact tag namespaces, no Changesets-bot-pushed tags.

---

## 4. TDD methodology for infra and devops work

The default `/tdd` cycle is "write a failing test, make it pass, refactor, verify". For devops that means:

### 4.1 Test layer per artifact

| Artifact                 | RED layer                                                                                                                      | GREEN                    | IMPROVE                   | VERIFY                                                                                                    |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------ | ------------------------ | ------------------------- | --------------------------------------------------------------------------------------------------------- |
| Terraform module         | `terraform plan -out` JSON-parse asserts the wrong resource set; `tflint` / `tfsec` / `Checkov` / OPA-Conftest policy violates | implement module         | extract submodule         | `terraform plan` clean against a golden snapshot, all policy bundles green, `terraform validate` succeeds |
| GHA workflow             | `act` local run fails or workflow-syntax linter fails                                                                          | write workflow           | extract reusable workflow | round-trip on a PR branch; verify required-checks pass                                                    |
| Deploy script            | shellcheck + bats test fails                                                                                                   | write script             | extract helpers           | dry-run on dev env                                                                                        |
| Smoke test (post-deploy) | smoke check returns non-zero on intentionally broken env                                                                       | bring env up             | extract assertion helper  | run against fresh deploy of the dev env                                                                   |
| Dashboard widget         | metric-fixture test asserts `0 datapoints == alarm`                                                                            | wire metric publish      | tune threshold            | publish a synthetic event, watch alarm trip                                                               |
| Operations UI            | playwright e2e fails on golden path                                                                                            | build pages              | extract components        | playwright against dev                                                                                    |

### 4.2 Coverage gates we enforce in CI

- TS workspaces: `jest --coverage` ≥ 80% lines + branches (separate `coverageThreshold` per workspace because the e2e workspace measures different things than the lib workspaces).
- Solidity: `forge coverage --report lcov` ≥ 80% lines on `l1-contracts/src/oxide/**` (excluding `mocks/**`). The forge IR coverage path is required because of inlining.
- Noir: `nargo test` must run + pass; coverage tooling for Noir is immature so we rely on per-path assertion presence reviewed manually.
- IaC: 100% of Terraform modules have at least one `terraform plan` JSON-snapshot test + clean tflint/tfsec/Checkov + a matching OPA/Conftest policy bundle.
- Smoke tests: the dev-deploy workflow ends with a `smoke` step that exits non-zero if the freshly-deployed env doesn't pass `scripts/post_deploy/smoke.ts`.

### 4.3 Reproducibility tests

These are the "tests" that protect the TEE versioning invariant:

- **EIF determinism test (`enclave/test/reproduce.sh`)**: build EIF twice in a row on the same runner; assert byte-identical `oxide-tee.eif` and identical `measurements.json` (PCR0/PCR1/PCR2). RED state = build is non-deterministic; the fix is pinning Dockerfile base images by digest, pinning all `yarn` deps via the existing `--immutable` invocation, and setting `SOURCE_DATE_EPOCH` for everything that timestamps.
- **PCR0 cross-runner test**: build EIF on two different runners (e.g. self-hosted runner A vs. self-hosted runner B), assert identical PCR0. RED state = something host-specific leaked into PCR0; fix is to find the leak (timezone, hostname in image, dynamic CRS download, etc.) and eliminate it.
- **Constant sync test (already present)**: `yarn-project/tee/src/types.test.ts` asserts `BRIDGE_CONSTANT_SECRET_HASH` matches `computeSecretHash(0)`. CI must run it on every PR.
- **Storage slot pinning test (to add)**: a forge/jest test that asserts the L2 contract's `balances` slot is 3 and `approved_signers` slot is 4. RED if storage layout drifts.
- **`FORCED_EXIT_NULLIFIER_COUNT = 10` cross-language test (to add)**: assert the constant matches across the Solidity portal, the Noir circuit, and the TS forced-exit client. RED if any one of the three changes.

---

## 5. Implementation phases

Each phase below is a self-contained slice. Phases that don't depend on each other can run in parallel (dependencies called out per phase).

### Phase 0 — Foundation

**Goal.** Onboard `oxide-dev` (the existing `Aztec Enclave` account `694559095512`, adopted in place) with a state backend, account baseline, OIDC trust to GitHub, and GHA repo prerequisites.

**Dependencies.** D1, D2, D5, D12 ratified. AWS CLI profile `oxide` configured for the `AdministratorAccess` SSO session into `694559095512` (already verified working).

**Tasks (TDD-discipline).**

0.1 Setup: optionally set the account alias to `oxide-dev` (`aws iam create-account-alias --account-alias oxide-dev --profile oxide`) for cosmetic clarity in the SSO portal. RED: write a `terraform plan -out plan.bin` + `terraform show -json plan.bin | jq` assertion test that fails until oxide's `terraform/bootstrap/` module stands up *inside `oxide-dev` (`694559095512`, region `us-east-1`)*: (a) the S3 state-backend bucket (`oxide-tfstate-<account-id>`, versioned, encrypted with the KMS key from this same apply) + DynamoDB lock table (`oxide-tfstate-locks`) + KMS key; (b) account-baseline configuration via `terraform/modules/oxide-account/` (mandatory account tags, default-encryption-on-everything, regional config, `CrossAccountObservabilityViewer` role placeholder for future cross-account observability). The module deliberately scopes itself to *workload-side* settings only — it does NOT touch the Org root, OUs, Identity Center, account creation, or org-level CloudTrail (the org-level `aztec-ca-sentinel` trail in `eu-west-2` already covers audit). GREEN: implement `terraform/bootstrap/`; do the first apply against local state using the `AWS_PROFILE=oxide` SSO session, then `terraform init -migrate-state` to move state into the S3 bucket that same apply just created. IMPROVE: parameterize `oxide-account/` on account-id so future staging/prod can reuse it.
0.2 RED: write a workflow-syntax test (`actionlint`) that requires every workflow to declare `permissions: read-all` at top level and only widen per-job. GREEN: add `.github/workflows/_meta/lint-workflows.yml` that enforces this.
0.3 RED: write a bats test that calls `aws sts get-caller-identity` via the OIDC role-assumption helper and fails until the trust policy is correct. GREEN: add `terraform/modules/github-oidc/` to mint the GitHub OIDC provider in `oxide-dev` and a per-service IAM role (one per pipeline that needs AWS access from CI). The module takes an account-id parameter so it can be reused as-is in staging/prod when those accounts land. The OIDC trust policy is scoped to the oxide GitHub repo + specific workflow/branch refs (not `*`). VERIFY: in a dummy PR, hit the dev role from GHA and see the identity.
0.4 RED: write a forbid-secrets test (`gitleaks` config in CI) that fails on plaintext keys. GREEN: configure gitleaks for the repo, allow-list the known `BRIDGE_CONSTANT_SECRET_HASH = 0x1f8eff…` constant explicitly. IMPROVE: pre-commit hook locally.
0.5 RED: write a `terraform plan` assertion test that demands a `terraform/modules/env-registry/` module emitting a JSON file listing dev's account ID + L1 chain + L2 chain (and TBD slots for staging/prod). GREEN: implement the module; the emitted JSON is published as a Terraform `output` and copied into `yarn-project/scripts/src/generated/env-registry.json` by a `terraform output -json env_registry > …` post-apply step. IMPROVE: codegen TS types for the rest of the workspace to import (`scripts/codegen/env-registry.ts`).
0.6 Document the topology in a new `infra/README.md`. (Doc-only task; no test.)
0.7 RED: write a bats test for `.claude/hooks/check_changesets.sh` (scope: the two npm-published libs only — `@oxide/oxide-client`, `@oxide/tee-attestation`) that asserts: (a) clean working tree → exit 0; (b) modified file under `yarn-project/tee-attestation/src/**` with no matching changeset → exit 2 with the expected wording; (c) same modification *with* `.changeset/<slug>.md` containing `@oxide/tee-attestation: minor` → exit 0; (d) test-only modification (`*.test.ts`) under a lib path → exit 0; (e) edit under a non-lib routine workspace (e.g. `yarn-project/tee-proxy/`) → exit 0 (out of scope per D12). GREEN: implement `check_changesets.sh` modeled on `check_design.sh` (same exit-code semantics, same stderr-as-feedback contract). IMPROVE: extract the path→package mapping to a static `.claude/hooks/routine_artifacts.tsv` so the hook and the CI gate (Phase 1.10) share the table.
0.8 RED: write a bats test for `.claude/hooks/suggest_changeset.sh` that asserts editing one of the two lib paths emits the nudge to stderr and exits 0 (informational, never blocking). GREEN: implement. VERIFY: wire both hooks into `.claude/settings.json` under `Stop` and `PostToolUse` matchers; round-trip a Claude session that touches `yarn-project/tee-attestation/src/index.ts` without adding a changeset and confirm the session is blocked at end.

**Deliverables.**

- New `terraform/` directory at repo root with `terraform/envs/dev/`, `terraform/modules/`. Hooked into `bootstrap.sh` so `./bootstrap.sh` runs `terraform fmt -check` + `terraform validate`.
- S3 state backend bucket + DynamoDB lock table + KMS key in `oxide-dev` (`694559095512`, `us-east-1`); state-key prefix `oxide/dev/terraform.tfstate`. Bootstrap state migrated from local into S3 on first apply.
- `oxide-dev` baselined via `terraform/modules/oxide-account/`. Org root, Identity Center, and org-level CloudTrail remain aztec-labs-owned and untouched.
- OIDC roles in dev, callable from GHA.
- `.github/workflows/_meta/lint-workflows.yml` + `gitleaks.yml` running on every PR.
- `.claude/hooks/check_changesets.sh` + `.claude/hooks/suggest_changeset.sh` + `.claude/hooks/routine_artifacts.tsv` (slim — two libs only) + updated `.claude/settings.json`.
- `infra/README.md` describing the layout.

**Verification.**

- A test PR can assume the dev OIDC role and call `aws sts get-caller-identity`.
- `terraform plan` against dev is clean (no drift) and idempotent.
- A planted secret in a test branch is caught by gitleaks.

OIDC roles minted in this phase:

```
"cd-dev"          = "arn:aws:iam::694559095512:role/oxide-cd-dev"
"ci-readonly-dev" = "arn:aws:iam::694559095512:role/oxide-ci-readonly-dev"
```

**Risks.**

- Adopting an existing account means existing resources (the `oxide-tee-test` CFN stack, its EC2/IAM role, the `StackSet-AWS-QuickSetup-SSM-*` stacks) coexist with Terraform-managed resources. Mitigation: Terraform manages only NEW resources during Phase 0–2; the pre-existing CFN stack is `terraform import`-ed in Phase 3 with the behavior-equivalence test as the gate. Until then, document the boundary in `terraform/bootstrap/README.md` so nobody manually nukes the CFN stack thinking it's stale.
- The state-backend bootstrap is the riskiest oxide-controlled step: local state holds the *only* knowledge of the bucket+lock-table until migration succeeds. Mitigation: commit the bootstrap module's `.terraform.lock.hcl` early, keep the local `terraform.tfstate` out of git but back it up to a private location before running `init -migrate-state`, and document the recovery path in `terraform/bootstrap/README.md`.
- OIDC trust policy bugs are easy to write and produce confusing "access denied" failures; the bats test in 0.3 is the only thing that catches them early.
- aztec-labs SCPs may silently deny actions we'd otherwise expect to succeed. Surface any unexpected `Deny` early; ask Joe if anything blocks us.

---

### Phase 1 — CI (PR validation)

**Goal.** Every PR runs the full correctness matrix and the format/lint matrix.

**Dependencies.** Phase 0 (the actionlint enforcement is helpful; phase 1 can otherwise run standalone).

**Tasks (TDD-discipline).**

1.1 RED: open a PR that breaks `forge fmt --check`; CI must fail. GREEN: add `.github/workflows/ci-format.yml` running `./bootstrap.sh format --check`. IMPROVE: cache nargo/forge/yarn between jobs.
1.2 RED: open a PR that breaks `yarn workspace … lint`; CI must fail. GREEN: add `.github/workflows/ci-lint.yml` running `yarn-project/bootstrap.sh lint`. IMPROVE: matrix across workspaces in parallel.
1.3 RED: open a PR that breaks a unit test in `yarn-project/tee`; CI must fail. GREEN: add `.github/workflows/ci-jest.yml` running `yarn workspaces foreach … test --coverage` and uploading lcov to Codecov (or to a CloudWatch-only sink if we don't want a vendor). IMPROVE: shard by workspace.
1.4 RED: open a PR that breaks a forge test; CI must fail. GREEN: add `.github/workflows/ci-forge.yml` running `forge test -vvv` and `forge coverage --report lcov` with an 80% gate. IMPROVE: shard by test contract.
1.5 RED: open a PR that breaks `yarn-project/end-to-end-oxide`; CI must fail. GREEN: add `.github/workflows/ci-e2e.yml`. The e2e tests boot real anvil + real Aztec sandbox, so this needs a larger runner; budget ~30 min. IMPROVE: cache the sandbox Docker image; use `--testPathPattern` to shard.
1.6 RED: open a PR that touches `noir-projects/**` and breaks `nargo check` or `nargo test`; CI must fail. GREEN: add `.github/workflows/ci-noir.yml`.
1.7 RED: open a PR that desyncs `BRIDGE_CONSTANT_SECRET_HASH`; CI must fail because `yarn-project/tee/src/types.test.ts` reverts. GREEN: ensure that file is in the jest matrix (it already is once 1.3 lands). VERIFY by intentionally desyncing on a throwaway branch.
1.8 Add the new cross-language constant tests called out in §4.3 (`FORCED_EXIT_NULLIFIER_COUNT`, storage slots). RED before adding, GREEN after.
1.9 RED: open a PR that touches files matching `.claude/hooks/check_design.sh`'s `RELEVANT_REGEX` but doesn't touch DESIGN.md; CI must fail with the same wording the hook uses. GREEN: port the hook into a GHA workflow `ci-design-sync.yml`. (The local hook reminds during a session; the CI workflow makes it a hard gate before merge.) IMPROVE: allow PR description to override with `[skip-design]` and require a justification line.
1.10 RED: open a PR that modifies `yarn-project/tee-attestation/src/**` (or `yarn-project/oxide-client/src/**`) without adding a matching `.changeset/*.md` entry; CI must fail. GREEN: add `.github/workflows/ci-changesets.yml` that reuses `.claude/hooks/routine_artifacts.tsv` (the same table the `Stop` hook uses) to compute the diff and assert a matching changeset. Use the official `changesets/changesets-cli` action where it makes sense. The wording must match the Claude `Stop` hook so authors see one consistent message. IMPROVE: allow PR description override `[skip-changeset]` for doc-only / test-only / chore PRs and require a justification line, mirroring `[skip-design]` from 1.9.
1.11 Required checks: configure branch protection on `main` to require all of the above plus a `ci-required` umbrella job that depends on them. Concurrency: `concurrency: { group: pr-${{ github.ref }}, cancel-in-progress: true }` on all PR-validation workflows.

**Deliverables.**

- `.github/workflows/ci-*.yml` for format, lint, jest, forge, e2e, noir, design-sync, changesets.
- `ci-required` umbrella workflow listed as the required check on `main`.
- Codecov (or local lcov upload) configured.
- Cross-language constant tests in place.

**Verification.**

- A no-op PR runs the full matrix and goes green in <15 min (excluding e2e, which we budget separately).
- A deliberate breakage of each gate fails the matching workflow.

**Risks.**

- e2e wall-time. Currently jest is `--runInBand --forceExit --testTimeout=300000`, so a single failed test can chew 5 min. Budget a larger runner and accept that e2e is the long tail.
- Noir builds pull `bb` which is heavy; cache aggressively.

---

### Phase 2 — Tag-driven dev deploy

**Goal.** One `dev-*` tag on `main` redeploys the **entire** dev environment for the tagged SHA. One workflow, one concurrency group, one smoke test at the end.

**Dependencies.** Phase 0 (OIDC roles, state backend), Phase 1 (green CI gate is what unblocks tag pushes).

The workflow `cd-dev.yml` runs in this fixed order. Each step is a job (or job group) with explicit dependencies, so a failure at any step halts the rest and the dev environment is left at the previous tag's state for that step.

```
verify-tag             →  guard rails: signed tag, points at main, CI green on this SHA
build-eif              →  reproducible EIF build on self-hosted Nitro runner, capture PCR0
terraform-apply        →  apply terraform/envs/dev (creates ECR repos, S3 buckets, dev nitro-host if missing)
push-images            →  push EIF + proxy + scripts images to dev ECR, tagged with the dev-* tag
publish-libs           →  npm publish @oxide/oxide-client + @oxide/tee-attestation under @dev with the tag version
deploy-bridge          →  `yarn workspace @oxide/scripts deploy:bridge --env dev` → fresh portal at dev-${tag}
register-enclave       →  `yarn workspace @oxide/scripts deploy:register-enclave --env dev` against the new portal
sync-static-sites      →  S3 sync registration-ui + predicate-docs + invalidate CloudFront
update-env-registry    →  append the new tuple (tag, portal, pcr0, eifSha256, gitSha) to dev.json and re-publish
smoke                  →  scripts/post_deploy/smoke.ts: GET /health, deposit→claim→balance, attestation freshness
notify                 →  Slack release note
```

**Tasks (TDD-discipline).**

2.1 RED: a workflow-syntax test asserts `cd-dev.yml` declares `concurrency: { group: deploy-dev, cancel-in-progress: false }` and triggers only on `push: { tags: ['dev-*'] }`. Currently fails because no workflow exists. GREEN: write the skeleton workflow with the steps above as separate jobs, each as a no-op stub. IMPROVE: extract reusable composite actions per step.

2.1.5 RED: integration test of `release-dev.yml` (`workflow_dispatch`). Asserts: (a) refuses if the input SHA is not on `main` (or if no SHA given and `main` HEAD has not changed since the last `dev-*` tag); (b) refuses if `ci-required.yml` has not gone green on the SHA; (c) computes the next tag as `dev-YYYY.MM.DD[-N]` where `N = (count of existing dev-YYYY.MM.DD* tags) + 1` (omit `-N` when `N == 1`); (d) emits a workflow annotation (warning, non-blocking) if the open "Version Packages" PR is unmerged at dispatch time; (e) creates a *signed* tag and pushes it. GREEN: implement `.github/workflows/release-dev.yml`. The push then triggers `cd-dev.yml` via the existing `dev-*` tag trigger; this workflow's job ends after the push. VERIFY: dispatch against a green SHA on `main`; confirm the resulting tag exists, `cd-dev.yml` picks it up, and the warning fires only when the Version Packages PR is open.

2.2 RED: `verify-tag` job. `release-dev.yml` (2.1.5) is the primary gate; this job is a defensive re-check so a hand-pushed tag (e.g. if someone bypasses dispatch) doesn't slip through. RED inputs to test: (a) unsigned tag → fail; (b) tag not on `main` → fail; (c) CI hasn't passed on this SHA → fail; (d) tag name doesn't match `^dev-\d{4}\.\d{2}\.\d{2}(-\d+)?$` → fail; (e) all four good → succeed. GREEN: implement using `gh api`. The CI-green check uses `gh run list --commit <sha> --workflow ci-required.yml` and requires `conclusion=success`.

2.3 RED: `build-eif` job. Reuses the reproducibility infrastructure: `enclave/test/reproduce.sh` builds the EIF twice and asserts byte-identical results; `pcr0-cross-runner.sh` is a follow-up. RED until these scripts exist and pass on the self-hosted Nitro runner. GREEN: pin Dockerfile base images by digest, set `SOURCE_DATE_EPOCH`, pin nsm-attest build tooling, capture build-arg fingerprint into `measurements.json`. The job emits `eifSha256`, `pcr0`, `measurementsJsonSha256` as workflow outputs consumed downstream. The bridge-context that goes into PCR0 (`PORTAL_ADDRESS`, etc.) is *not* known until `deploy-bridge` runs — so `build-eif` builds against a deterministic *placeholder* context and we redo the build inside `register-enclave` once the real portal is known. **Alternative considered:** swap step order to `deploy-bridge → build-eif → register-enclave`. We picked the placeholder-first approach so a non-deterministic EIF surfaces before any on-chain side effects. The placeholder build's `pcr0` is discarded; the post-deploy build's `pcr0` is what lands in the registry.

2.4 RED: `terraform-apply` job. Same as Phase 0 (the test is the snapshot diff), but now also pulls in modules added in Phase 3 (ECR, nitro-host, static-sites, env-registry-bucket, dashboard). GREEN: `terraform init` → `terraform plan -out plan.bin` → `terraform apply plan.bin` against `terraform/envs/dev`. IMPROVE: emit a deploy event to CloudWatch.

2.5 RED: `push-images` job. A docker-image smoke asserts `oxide-tee:${tag}-${pcr0_short}`, `oxide-tee-proxy:${tag}`, and `oxide-scripts:${tag}` exist in dev ECR with immutable tags. GREEN: docker login (OIDC), tag, push. IMPROVE: cosign-sign on push.

2.6 RED: `publish-libs` job. `npm view @oxide/oxide-client@dev` returns the Changesets-bumped version. RED until the workflow exists. GREEN: read each lib's `package.json` `version` field (which `changesets/action` has already bumped on the merged Version Packages PR — see D12 / §3.5), append `-dev.${gitSha-short}` for traceability, and `npm publish --tag dev`. Same for `@oxide/tee-attestation`. IMPROVE: parallel matrix. (Workspaces outside the two libs are not published here; everything else ships as ECR images or S3 artifacts under the `dev-*` tag.)

2.7 RED: `deploy-bridge` job. Forge fork test asserts `deploy:bridge --env dev` produces a fresh portal + initializes it correctly. RED until the script supports the `--env dev` flag with the deployer key fetched from Secrets Manager. GREEN: extend the script. The output portal address is captured as a workflow output and consumed by `register-enclave` and `update-env-registry`.

2.8 RED: `register-enclave` job. RED until the job rebuilds the EIF against the real portal context, pushes the *real* EIF image to ECR, deploys it to the dev nitro-host via SSM Run Command, waits for `/health`, then runs `deploy:register-enclave` end-to-end (CA chain, leaf, COSE hash, COSE sig, registerTee, L2 consume). GREEN: implement. The Dev EOA's call to `setApprovedTeePcr0` on the fresh portal is part of `deploy:register-enclave` (one extra step that's only used by dev; staging/prod will replace it with a multisig flow).

2.9 RED: `sync-static-sites` job. Playwright smoke asserts `https://register.dev.oxide.example` and `https://predicate.dev.oxide.example` return 200 with the tag-derived content hash. GREEN: build registration-ui + predicate-docs, S3 sync, CloudFront invalidate.

2.10 RED: `update-env-registry` job. A JSON-schema test asserts the published `dev.json` has the new entry appended and `current` points at it. GREEN: append + re-upload to `s3://oxide-env-registry-dev/dev.json` behind CloudFront. The bucket has public-read; uploads come only from the deploy role.

2.11 RED: `smoke` job. `scripts/post_deploy/smoke.ts` calls the dev TEE proxy `GET /health`, exercises a deposit→claim→balance check against the new portal, exits non-zero on any failure. RED until written; GREEN by implementing it.

2.12 RED: forced-failure test of "two `release-dev.yml` dispatches within 30s" (which push `dev-YYYY.MM.DD-1` then `-2` in quick succession). Expected behavior: both `cd-dev.yml` runs queue, second runs after first finishes, neither is cancelled. GREEN: confirm `concurrency` is set correctly. IMPROVE: a workflow-level lock test using a `dispatch` matrix.

**Deliverables.**

- `.github/workflows/cd-dev.yml` orchestrating the above eleven steps.
- `scripts/post_deploy/smoke.ts` runnable locally against any dev tuple from the env registry.
- The env registry bucket + CloudFront distribution published as Terraform.
- `enclave/aws/deploy.sh` extended (or replaced) by the SSM Run Command flow used in `register-enclave`.

**Verification.**

- Dispatching `release-dev.yml` against a green `main` SHA produces a `dev-YYYY.MM.DD` tag; the resulting `cd-dev.yml` run yields a fresh dev portal address, the dev TEE proxy talking to it, `@oxide/oxide-client@dev` + `@oxide/tee-attestation@dev` published at the Changesets-bumped version, the EIF in ECR, the static sites updated, the env registry pointing at the new tuple, and the smoke test green — all within one workflow run.
- A second dispatch the same day produces `dev-YYYY.MM.DD-2`. Two dispatches within 30s queue, run serially, and land independent fresh portals.

**Risks.**

- EIF build reproducibility is hard. Common leak sources: timestamps, hostnames, random readdir order, build-arg ordering, `apt`/`dnf` package upgrades during build. We pin via digest on `node:24-slim` but base AL2023 packages on the host could matter. Plan to spend real time finding leaks before relying on the published PCR0.
- npm publish requires an npm token. That's the one long-lived secret. Store in GH org secrets, restrict to the `publish-libs` job only.
- The dev EOA holds the deployer key in Secrets Manager. Acceptable for dev (no real value at risk); the staging/prod revision replaces this with a multisig flow.
- The placeholder-then-real EIF build doubles the slowest step. If the second build is non-deterministic against the first, we have a bug to find — but better to surface it here than after deploy.

---

### Phase 3 — IaC consolidation

**Goal.** Everything we run on AWS dev is managed by `terraform/` modules. The old `enclave/aws/stack.yaml` CloudFormation file is migrated and removed (with a behavior-equivalence test as the gate).

**Dependencies.** Phase 0 (state backend, baseline), Phase 1 (CI runs), Phase 2 (the deploy workflow needs the modules this phase ships).

**Tasks.**

3.1 RED: pin the current `enclave/aws/stack.yaml` deployed-state by running `terraformer import` against the live dev box and snapshotting the `terraform plan` diff. GREEN: hand-port the resources into `terraform/modules/nitro-host/` until the diff is empty (or knowingly improved with explicit before/after notes). VERIFY: `terraform apply` against a throwaway account, then run the existing `enclave/aws/deploy.sh` against it; smoke must pass.

3.2 Add modules for: ECR repos (`terraform/modules/oxide-ecr/`), S3 buckets (proxy bundles, env-registry, registration UI, predicate docs), CloudFront distributions, ACM certs, Route53 records, SSM Parameter Store paths, Secrets Manager entries (`terraform/modules/secrets/`).

3.3 RED: tflint + tfsec + Checkov + OPA-Conftest policy bundles clean across all modules (treat S3-without-encryption, IAM-wildcard-action, public-bucket-without-justification, missing-VPC-flow-logs, etc. as errors). The env-registry bucket is the one allowed public-read S3 bucket and is whitelisted explicitly. GREEN: tighten IAM, enable bucket logging, enable CloudTrail. IMPROVE: extract `terraform/modules/secure-bucket/` and `terraform/modules/secure-role/`.

3.4 Add a `terraform-plan` GHA workflow (`.github/workflows/terraform-plan.yml`) that, on every PR touching `terraform/**`, runs `terraform plan` for dev and posts the human-readable diff as a sticky PR comment.

**Deliverables.** Terraform-managed AWS dev infra rooted at `terraform/`, policy bundles clean, the old CloudFormation file removed.

**Verification.** The Phase 2 `cd-dev.yml` workflow uses only Terraform-managed resources. tflint/tfsec/Checkov/OPA-Conftest clean. Diff-on-PR posts.

---

### Phase 4 — Dev observability dashboard

**Goal.** Single CloudWatch dashboard in the dev account, accessible to the project team, showing every dev service's health.

**Dependencies.** Phase 3 (Terraform module foundations).

**Tasks.**

4.1 RED: `terraform plan` JSON-snapshot test of a `terraform/modules/dashboard/` module that includes widgets for: enclave health, request rate, p50/p99 latency, error rate, attestation freshness; proxy request rate + 4xx/5xx; portal `frozen` flag; block-lag; env-registry consistency (registered `pcr0` matches on-chain `approvedPcr0`).
4.2 GREEN: implement the dashboard. Use composite alarms for "service down" rollups.
4.3 RED: synthetic event test — publish a fake "freeze" event to the relevant log group and assert the matching alarm trips and emits a Slack notification (via SNS → Lambda → Slack webhook).
4.4 GREEN: wire the alarms to a `#oxide-dev-alerts` Slack channel. (PagerDuty is a staging/prod concern.)
4.5 Access control: dashboard URL is reachable to anyone with `AdministratorAccess` SSO in `oxide-dev`. No separate observability account in this revision.

**Deliverables.**

- `terraform/modules/dashboard/` applied into `oxide-dev`.
- Alarms + composite alarms + Slack integration.
- `OPERATIONS.md#dashboard` describing widget meanings.

**Verification.**

- Open the dashboard URL, see live data from dev.
- Trigger synthetic events for each alarm, observe the Slack ping.

**Risks.**

- CloudWatch log retention defaults are long and expensive. Set a 14-day retention on dev log groups explicitly.

---

### Phase 5 — Public TEE registration portal (dev)

**Goal.** Anyone with a wallet on the internet can register a new TEE against the deployed dev portal. In dev, the dev EOA approves PCR0s directly (no multisig); the UI exposes the registration flow against whatever portal `dev.json` lists as `current`.

**Dependencies.** Phase 2 (deploy pipeline), Phase 3 (Terraform provisions the S3 + CloudFront).

**Tasks.**

5.1 RED: playwright e2e against `https://register.dev.oxide.example` asserts the landing page exists. GREEN: deploy the SPA shell. Stack: Next.js static export OR Vite + React; either is fine. Wagmi/RainbowKit for wallet. Posting txs via the wallet, not via a backend.

5.2 RED: playwright e2e that completes the full TEE registration pipeline against the current dev portal end-to-end: paste in an enclave HTTP URL, the UI fetches `getAttestation`, walks the 4-stage pipeline (CA chain, leaf, COSE hash, COSE sig, registerTee), and the L2 `consume_signer_registration`. GREEN: implement.

5.3 RED: the UI reads the current dev portal address from `dev.json` (env registry, Phase 2.10) at page load, not from a build-time constant. GREEN: implement; verify a fresh `dev-*` deploy is picked up by reloading the page (no re-deploy of the UI needed for portal-address changes).

5.4 RED: archival — every successful registration is recorded into an S3 archive under `s3://oxide-registrations-dev/${tee_address}-${timestamp}.json` containing the attestation doc + the L1 tx hashes + the L2 tx hash. RED until the archiver Lambda is wired. GREEN: emit the archive via a Lambda triggered by the on-chain `TEEAdded` event.

5.5 Surface a clear error when the freshly-built enclave's `pcr0` is not yet approved (shouldn't happen in dev because the deploy registers it, but the UI should still handle it).

5.6 Document the user flow in `OPERATIONS.md#register-an-enclave` with screenshots.

**Deliverables.**

- `apps/registration-ui/` (new yarn workspace) — Next.js or Vite SPA.
- `apps/registration-archiver/` (new yarn workspace) — Lambda that archives registrations.
- Terraform modules `terraform/modules/registration-ui/` and `terraform/modules/registration-archiver/`.
- DNS: `register.dev.oxide.example`.

**Verification.**

- A clean browser, a fresh wallet, and the current dev tuple from `dev.json` can complete a registration end-to-end.
- The archive bucket contains the registration record within 60s of the L1 event.

**Risks.**

- Gas. The 4-stage pipeline can run into `~16M` gas per CA cert under Osaka. The UI needs to surface gas estimates clearly so users don't get griefed by failed txs.

---

### Phase 6 — Predicate documentation portal (dev)

**Goal.** Public static site documenting the current dev portal's predicate.

**Dependencies.** Phase 2, Phase 3.

**Tasks.**

6.1 RED: playwright e2e asserts `https://predicate.dev.oxide.example` lists the current dev portal address and the address of its predicate contract. GREEN: build the static site. Data source: `dev.json` (env registry) fetched at page load.

6.2 RED: page documents the predicate's `verify` semantics. In dev that's `MockPredicate(true)`: "always returns true; no KYC; testnet only" — a hand-written description committed alongside the predicate code.

6.3 RED: a status check runs `PREDICATE.verify(0x…, "0x")` against a known test address and shows the current result with a timestamp. Live data, not cached.

6.4 Document predicate-swap policy: predicates are *immutable per portal* (the portal stores `PREDICATE` as a constructor-time immutable). Swapping the predicate means a new portal, which in dev means a new `dev-*` tag.

**Deliverables.**

- `apps/predicate-docs/` (new yarn workspace).
- `terraform/modules/predicate-docs/`.
- DNS record.

**Verification.**

- A user visits the URL and can determine, for the current dev portal, what predicate is enforced and what its current behavior is.

---

### Phase 7 — Staging + production (deferred)

Out of scope for this revision. Tracked separately. The work that will land here:

- A second `oxide-staging` AWS sub-account (request to `joe@aztec-labs.com`).
- A second `oxide-prod` AWS sub-account (request to `joe@aztec-labs.com`).
- Per-env tag namespaces (or extension of the single-tag model — TBD).
- Multisig (Safe) ownership transfer for the staging and prod portals.
- Multi-AZ enclave fleet + NLB + rolling-upgrade SSM Run Command (the HA work formerly outlined as Phase 5).
- Multisig-gated PCR0 approval flow + `pcr0-registry.json` with build-provenance attestation (the consequential version of D11).
- Freeze runbook with tabletop exercise.
- Production cutover with access-revocation step.

The dev-environment pieces shipped in Phases 0–6 are designed so that each module (the `oxide-account` module, the OIDC module, the `nitro-host` module, the dashboard module, the registration-ui module) takes an account-id / env parameter and can be reused as-is for staging/prod when this phase lands.

---

## 6. Dev component baseline (consolidated)

Single-instance dev. Full HA is in Phase 7.

| Component                                 | Detect failure                                                              | Recovery (dev-acceptable)                                                       | Upgrade strategy                                                              |
| ----------------------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| L1 TEEPortal (dev)                        | CloudWatch metric on `getProvenCheckpointNumber()` lag + indexer revert rate | n/a (immutable testnet contract; new portal per `dev-*` tag)                   | A `dev-*` tag deploys a fresh portal at a new address; env registry updated  |
| L1 CertManager / NitroValidator (dev)     | Same indexer                                                                | n/a                                                                             | Replaced together with portal                                                 |
| L1 EscapeDoorVerifier (dev)               | Same indexer                                                                | n/a                                                                             | Auto-generated from circuit vk; new circuit ⇒ new vk ⇒ new portal             |
| L1 Predicate (dev)                        | Indexer + status check on `verify`                                          | n/a                                                                             | `MockPredicate(true)` in dev; immutable per portal                            |
| L2 AssertedTokenContract (dev)            | CloudWatch + Aztec node                                                     | n/a                                                                             | New contract per `dev-*` tag                                                 |
| TEE enclave (Nitro EIF)                   | Proxy-emitted CW metrics + NLB health                                       | `Restart=on-failure` systemd; if instance unhealthy, manual SSM-driven reboot   | `dev-*` tag rebuilds + redeploys via SSM Run Command in Phase 2.8           |
| TEE proxy                                 | Same                                                                        | Same systemd unit on same instance                                              | Same SSM Run Command pulls the new bundle alongside the new EIF              |
| Operator scripts (CI-invoked)             | GHA job duration metric                                                     | GHA retries transient steps; scripts are idempotent                             | Published as Docker image per `dev-*` tag                                    |
| Operator scripts (human-invoked)          | n/a                                                                         | n/a                                                                             | Docker image versioned per tag; operators pull explicit tags                  |
| Registration UI / predicate docs          | CloudFront request metrics                                                  | CloudFront edge-cache continues serving on origin outage                        | Atomic S3 sync + invalidation per `dev-*` tag                                |
| Dashboard                                 | CloudWatch inherent                                                         | CW inherent                                                                     | `terraform apply` of the dashboard module                                     |

---

## 7. Concurrency matrix

| Pipeline                       | Concurrency group           | Cancel in progress? | Rationale                                              |
| ------------------------------ | --------------------------- | ------------------- | ------------------------------------------------------ |
| PR validation (`ci-*.yml`)     | `pr-${{ github.ref }}`      | YES                 | Newer commit obsoletes older                           |
| Dev deploy (`cd-dev.yml`)      | `deploy-dev`                | NO                  | Half-applied infra / fresh portal mid-flight is worse than queued |
| `terraform-plan.yml` (PR-time) | `tf-plan-${{ github.ref }}` | YES                 | Plan is read-only; new commits supersede               |

---

## 8. File-layout deltas (what we add to the repo)

```
.changeset/                 # Changesets workspace (slim: two libs only)
  config.json               # `linked: []`, `access: "public"`, only @oxide/oxide-client + @oxide/tee-attestation in scope
  README.md
  <slug>.md                 # one per PR that touches a lib
.claude/
  hooks/
    check_changesets.sh     # Stop hook: blocks if a lib path is dirty without a matching changeset
    suggest_changeset.sh    # PostToolUse hook: nudges when editing a lib path
    routine_artifacts.tsv   # path-prefix → @oxide/<lib>; shared by both hooks + ci-changesets.yml
.github/
  workflows/
    ci-format.yml
    ci-lint.yml
    ci-jest.yml
    ci-forge.yml
    ci-e2e.yml
    ci-noir.yml
    ci-design-sync.yml
    ci-changesets.yml       # PR-time gate; reuses routine_artifacts.tsv
    ci-required.yml         # umbrella
    release-dev.yml         # workflow_dispatch; computes next dev-YYYY.MM.DD[-N] tag, signs, pushes
    cd-dev.yml              # the one CD workflow; on: push, tags: dev-*
    cd-release-pr.yml       # changesets/action; maintains the "Version Packages" PR
    terraform-plan.yml      # PR comment with `terraform plan` diff for dev
    _meta/
      lint-workflows.yml
      gitleaks.yml
terraform/                  # IaC root
  package.json              # `@oxide/infra` private; exists for workspace discovery only
  README.md
  bootstrap/                # State backend (S3 + DynamoDB + KMS) + account baseline inside oxide-dev
  envs/
    dev/main.tf
  modules/
    env-registry/           # emits per-env JSON; published to S3 in Phase 2
    oxide-account/          # reusable Organizations sub-account baseline
    github-oidc/            # GitHub OIDC provider + per-service IAM role; account-id parameterized
    secrets/                # AWS Secrets Manager wrapper
    oxide-ecr/              # ECR repos + lifecycle policies
    nitro-host/             # replaces enclave/aws/stack.yaml
    registration-ui/        # S3 + CloudFront for register.dev.oxide.example
    registration-archiver/  # Lambda + S3 archive
    predicate-docs/         # S3 + CloudFront for predicate.dev.oxide.example
    env-registry-bucket/    # public S3 bucket + CloudFront for dev.json
    dashboard/              # CloudWatch dashboard + alarms + Slack integration
    secure-bucket/          # extracted in Phase 3 IMPROVE
    secure-role/            # extracted in Phase 3 IMPROVE
  policies/                 # OPA/Conftest bundles
    iam.rego
    s3.rego
    ...
  test/
    snapshots/              # `terraform show -json` golden files
    plan/                   # vitest tests that parse plan JSON and assert resource shape
apps/
  registration-ui/          # new yarn workspace
    package.json
    src/...
    e2e/playwright.config.ts
    e2e/registration.spec.ts
  predicate-docs/           # new yarn workspace
    package.json
    src/...
  registration-archiver/    # new yarn workspace (Lambda)
    package.json
    src/handler.ts
enclave/
  test/
    reproduce.sh
    pcr0-cross-runner.sh
yarn-project/
  scripts/
    src/
      post_deploy/
        smoke.ts
OPERATIONS.md               # new
```

`bootstrap.sh` is extended to fan out to `terraform/` and `apps/*`. The existing format/lint/test targets pick up the new workspaces automatically because they already iterate `@oxide/*`.

---

## 9. Sequencing summary

```
Phase 0 ── Phase 1 ── Phase 2 ── Phase 3 ── Phase 4
                                    │
                                    ├── Phase 5
                                    └── Phase 6

Phase 7 (staging/prod) — separate future revision
```

Phases 4, 5, 6 can run in parallel once Phase 3 lands.

Realistic calendar (single engineer, no other interruptions; multiply by 1.5× for normal interrupts):

- Phase 0: 3 days
- Phase 1: 4 days
- Phase 2: 8 days (the EIF reproducibility work is where the time goes)
- Phase 3: 4 days
- Phase 4: 3 days
- Phase 5: 5 days
- Phase 6: 2 days

Total ~29 person-days. Parallelizable to ~3.5 weeks with two engineers.

---

## 10. Risks and open questions (consolidated)

### Open questions (need owner answers before we start)

- ~~Q1. Account topology.~~ **Answered:** aztec-labs Org `o-52h87hybly`; `oxide-dev` = existing `Aztec Enclave` sub-account `694559095512`; region `us-east-1`.
- Q2. Domain: what root domain do we use? (Plan assumes `oxide.example`.)
- Q3. Predicate strategy on the dev portal: stay with `MockPredicate(true)`, or front a real Predicate fork for higher-fidelity rehearsal? (Recommend stay with mock for this revision.)
- Q4. Slack workspace + channel for dev alerts.
- Q5. Is there a budget cap on AWS dev spend? (Single-instance dev is ~$80-150/mo for the c5.xlarge + storage + CloudFront.)

### Risks (we plan around them)

- R1. EIF non-reproducibility. Mitigation: Phase 2.3 is built around this; treat as a first-class TDD problem.
- R2. The placeholder-then-real EIF build doubles the slowest step. If the second build is non-deterministic against the first, we have a bug to find. Surface it before relying on the published PCR0.
- R3. Aztec L2 testnet timelines may not match our schedule. Mitigation: dev runs on Aztec testnet; if testnet is down, the local Aztec sandbox is the fallback for in-loop iteration.
- R4. We have no current code coverage measurement, so the 80% gate may surface tech-debt-shaped issues in Phase 1. Mitigation: start with a lower gate (60%) for legacy code and ratchet up; new code is 80% from day one.

---

## 11. What this plan does NOT cover (explicitly out of scope)

- **Staging + production environments.** Multi-AZ HA, multisig (Safe) ownership, freeze runbooks, production cutover, cross-account observability, paging vendors. All deferred to a future plan revision and stubbed as Phase 7.
- **Public PCR0 registry with multisig provenance.** The dev env registry (D11) is the simplest possible substitute; the consequential version lives in the future revision.
- **Smart contract auditing process and remediation cycles.** Belongs in a separate security plan.
- **Bug bounty / responsible disclosure program.** Separate.
- **User-facing wallet integrations beyond the dev registration UI and dev predicate docs.** The client SDK is enough; downstream wallet integrations are partner work.
- **Legal / compliance work around bridge operation** (KYC structure of Predicate, geo-restrictions, etc.). The Predicate slot is an architecturally-clean place to plug those in, but the *content* of those policies is a product/legal decision.
- **Performance optimization** of the on-chain Jacobian ECDSA / SHA-384 staging beyond what already exists.
- **Aztec-rollup-side operational concerns.** We depend on a healthy rollup; we don't run it.

---

End of plan. Owner: please ratify §3 (D1–D11) and answer the remaining §10 open questions (Q1 answered above); once those are settled the Phase 0 tasks can be turned into a task list and started.
