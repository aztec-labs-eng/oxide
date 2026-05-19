# Oxide DevOps Plan

> Status: draft, awaiting owner ratification of the open decisions in §3.
> Methodology: every implementation phase below is structured as a TDD loop (RED → GREEN → IMPROVE → VERIFY). Coverage gate is 80% for all new TS / Solidity / IaC code we introduce, matching `~/.claude/rules/common/testing.md`. The plan itself does NOT loosen that gate for infra code — infra tests are real tests (`terraform plan` snapshot + JSON-parse assertions, tflint / tfsec / Checkov, OPA/Conftest policy bundles, terratest-style integration, smoke).

---

## NOTE TO CLAUDE

NEVER INCLUDE MENTION OF THIS DOCUMENT OR ITS PHASES IN THE CODE YOU CREATE.

THIS DOC IS TEMPORARY.

## 0. Goals (verbatim from the request)

1. **Release engineering** — working/documented PR-to-prod flows for every service, including CI, IaC, deployment management. Cancelled / concurrent deployments handled. Every PR into a target branch deploys; TEE code has a per-portal-version code-hash strategy instead.
2. **High availability** — every component has a documented and implemented story for load detection/handling, crash recovery, and upgrades.
3. **Dashboard** — single AWS-hosted view of all service health, in the correct account, with controlled access.
4. **Operations** — documented and implemented:
   - TEE registration (publicly accessible)
   - Predicate docs (publicly accessible)
   - Multisig establishment for portal freeze
   - Portal freeze operations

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

### 1.3 What's missing relative to the goals

| Goal                       | Gap                                                                                                                                                                                                        |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CI                         | No `.github/` directory. No CI runs `forge test`, `jest`, `format --check`, `lint`, `nargo test`, or the Noir circuit reproducibility check anywhere automatic.                                            |
| CD non-TEE                 | No deploy-on-merge anywhere. The bridge/contract deploys are one-shot manual; the scripts package has no published release.                                                                                |
| CD TEE                     | `enclave/aws/deploy.sh` is dev-box-only. No reproducible EIF build in CI. No measurement attestation chain (we don't sign or publish `measurements.json`). No portal-version → approved-PCR0-set registry. |
| HA enclave                 | Single EC2, single enclave, single EIP, single AZ. `Restart=on-failure` only. No load shedding.                                                                                                            |
| HA proxy                   | Same single EC2 host as the enclave; no LB.                                                                                                                                                                |
| HA L1/L2                   | Inherent on the chain itself, but no operator-side monitoring (no alarms on freeze events, on RegisterTee failures, on stale rollup heads, on cap exhaustion).                                             |
| Dashboard                  | None. CloudWatch is unused beyond default EC2 metrics.                                                                                                                                                     |
| Public TEE registration UX | The registration *flow* exists as a TS CLI; nothing is publicly hosted.                                                                                                                                    |
| Public predicate docs      | DESIGN.md describes `IPredicate.verify` but no public site documents the deployed predicate per portal.                                                                                                    |
| Multisig                   | Owner is whatever single EOA deployed the portal. No Safe. No documented signer set or rotation.                                                                                                           |
| Freeze runbook             | Mechanism described in §2.8 of DESIGN.md but no operator runbook for "when do we freeze", "who calls it", "what we tell users".                                                                            |

### 1.4 Constraints we must respect

These are non-negotiable; every decision below is bounded by them.

- **PCR0 reproducibility.** Any change to a file under §1.5 below changes PCR0. Reproducibility of the EIF in CI is therefore a *correctness* property, not a nice-to-have: a non-reproducible build means the published PCR0 is meaningless because no third party can re-derive it.
- **No `@aztec/*` on the operator host.** Stated in `enclave/aws/README.md` and asserted in the deploy script. Hosting decisions cannot drag aztec deps onto the host.
- **Bridge identity is baked into PCR0** via `enclave/Dockerfile` ARGs (`PORTAL_ADDRESS`, `L1_CHAIN_ID`, `L2_TOKEN_ADDRESS`, `ROLLUP_VERSION`). Distinct bridges (incl. testnet vs mainnet) ⇒ distinct EIFs ⇒ distinct PCR0s. Any "multi-environment" deploy has to fan out the EIF build per env.
- **L1 contracts are immutable once deployed.** The portal has no upgrade proxy. "Deploying a new version" means deploying a new portal, freezing the old one, and migrating. CD for the portal therefore has special semantics — see §3.5 and Phase 3.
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

CI must treat any PR touching the first eight as a candidate for a new TEE measurement (force the EIF build + measurement diff job to run).

---

## 2. Environments and accounts

Proposed environment layout — needs owner ratification (§3).

| Env       | L1                    | L2            | Predicate                                    | TEE deployment                                                     | Multisig signers             | Purpose             |
| --------- | --------------------- | ------------- | -------------------------------------------- | ------------------------------------------------------------------ | ---------------------------- | ------------------- |
| `local`   | anvil + local sandbox | local sandbox | `MockPredicate(true)`                        | `tee-local` in-process or local Docker enclave                     | n/a                          | dev loop, e2e tests |
| `dev`     | Sepolia               | Aztec testnet | `MockPredicate(true)`                        | single-AZ EC2 stack, hot-deploy on every merge to `main`           | dev EOA                      | smoke-test commits  |
| `staging` | Sepolia               | Aztec testnet | real Predicate fork (or mock with audit log) | multi-AZ EC2 stack, deployed by `<artifact>-v*-rc*` tags on `main` | 2-of-3 (project team)        | release rehearsal   |
| `prod`    | Ethereum mainnet      | Aztec mainnet | real Predicate                               | multi-AZ EC2 stack, manual approval gate                           | 3-of-5 (project team + cold) | end-user bridge     |

Each env lives in its own AWS account under **aztec-labs' existing AWS Organization** (federated to Google Workspace via SAML through AWS IAM Identity Center; the SSO portal already exposes the `Aztec Enclave` account `694559095512`). Cross-account access for humans is via Identity Center permission sets that aztec-labs admins assign per Google identity. The dashboard is in a dedicated "observability" account that has read-only access to dev/staging/prod via a `CrossAccountObservabilityViewer` role.

**Phase 0 only onboards `oxide-dev`, which is the existing `Aztec Enclave` sub-account `694559095512`** — adopted in place rather than provisioned fresh, since the account is already single-purpose-oxide. It does NOT touch the Org root, Identity Center, or org-level CloudTrail (`aztec-ca-sentinel` in `eu-west-2`) — those are aztec-labs-owned. `oxide-staging`, `oxide-prod`, and the observability sub-account are requested from `joe@aztec-labs.com` (mgmt account `278380418400`) and onboarded later — staging when Phase 2 first needs it, prod ahead of the Phase 10 cutover, observability when Phase 6 lands. The account-baseline module and OIDC pattern are designed so onboarding each new sub-account is `terraform apply` only, no schema redesign. Home region: `us-east-1`.

---

## 3. Decisions to ratify (owner sign-off before Phase 0)

These are the choices that, if changed later, force significant rework. Each has a recommendation with rationale; flag any you'd override before we start.

- **D1. IaC tool: Terraform; oxide enrolls under aztec-labs' existing AWS Organization.** aztec-labs already runs Org `o-52h87hybly` (FeatureSet ALL, SCPs enabled), management account `278380418400` (`joe@aztec-labs.com`), federated to Google Workspace via SAML through AWS IAM Identity Center. The existing `Aztec Enclave` sub-account `694559095512` is currently single-purpose (only the `oxide-tee-test` CloudFormation rig from `enclave/aws/stack.yaml` + org-managed `StackSet-AWS-QuickSetup-SSM-*` glue) and is **adopted as `oxide-dev`** rather than asking Joe to provision a parallel account. Discovery showed `AdministratorAccess` on this account, no existing S3/DynamoDB/KMS/ECR/OIDC, region `us-east-1`. Oxide does NOT create a parallel Org. Future asks to Joe: `oxide-staging` ahead of Phase 2, `oxide-prod` ahead of Phase 10, observability ahead of Phase 6. Oxide's `terraform/bootstrap/` module handles only the *workload-side*: state backend (S3 + DynamoDB + KMS in `oxide-dev`), per-account baseline tags + default encryption + observability role, and the GitHub OIDC provider/roles. Org root, OUs, Identity Center, and org-level CloudTrail (`aztec-ca-sentinel` in `eu-west-2`) are aztec-labs-owned and *not* in oxide's Terraform. Terraform is the tool choice on its own merits (mature AWS provider, well-trodden S3+DynamoDB state-backend story, infra layer not coupled to a Node runtime); alternatives considered and rejected: AWS CDK (Node-runtime bootstrap dependency for an infra layer that should outlive any single language stack), raw CloudFormation (composition gets painful at scale, no `plan` ergonomics). **Phase 0 scope:** onboard `oxide-dev` (= the existing `Aztec Enclave` account) only; staging/prod added later via the same `terraform/modules/oxide-account/` module. State backend bootstrap: "local-state apply, then `terraform init -migrate-state` into S3" — inside the `oxide-dev` account. **The existing `oxide-tee-test` CFN stack stays running** until Phase 4 migrates it to Terraform via the behavior-equivalence test gate.
- **D2. CI provider: GitHub Actions.** The repo is on GitHub (per `gh` use in `~/.claude/rules`). Self-hosted runners only for the EIF reproducibility job (needs Nitro-capable hardware to run `nitro-cli build-enclave` and capture measurements). All other jobs on hosted runners. Alternative: CircleCI / BuildKite (more capable but new account/billing). Recommend GHA. USER INPUT: Approved. Use GHA.
- **D3. CD trigger model: trunk + per-artifact tags.** `main` is the only long-lived branch. There are no `release/*` branches; staging and prod are tag-driven so each artifact's deploy semantics map cleanly to its own trigger.
  - **Dev:** every merge to `main` fans out to per-artifact dev pipelines (libs to `npm@dev`, proxy/scripts/EIF to dev ECR, infra `terraform apply` against the dev env, fresh L1+L2 bridge to `dev-<sha>` per Phase 2.5, dev TEE rolled to the ASG per Phase 3.5).
  - **Staging / prod:** driven by per-artifact tags on `main`. Each tag is a `git tag` on a specific `main` SHA — no branch cuts, no cherry-picks, no back-merges. Convention: `<artifact>-v<semver>-rc<n>` deploys to staging only; bare `<artifact>-v<semver>` deploys to prod behind a GHA `environment: prod` approval gate (reviewers = multisig signer GH identities).
  - **Tag namespaces (each maps to its own workflow):**
    - `proxy-v*`, `client-v*`, `attestation-v*`, `scripts-v*`, `infra-v*`, `ui-v*` — straightforward CD; staging on `-rc*`, prod on bare semver.
    - `contracts-v*` — runs `produce_prod_deploy_bundle.ts`, posts a Safe transaction bundle to Safe Tx Service. CI never auto-executes on staging/mainnet. The manifest under `infra/contracts/manifests/<env>.json` is the source-of-truth that the bundle is diffed against.
    - `tee-v*` — reproducible EIF build + `pcr0-registry.json` PR + Safe proposal `setApprovedTeePcr0` (see Phase 3). Builds the EIF per env-in-scope, since bridge-context differs by env and therefore so does PCR0.
  - **TEE on dev** is the one place an EIF is built without a tag: `cd-tee-dev.yml` runs on every merge to `main` because the dev bridge it pulls into is itself per-`<sha>`. Staging and prod TEE are tag-only.
  - **Hotfixes** are forward-fix on `main` and re-tag (e.g. `proxy-v1.4.1` instead of patching `release/1.4`). The audit artifact is the tag, not a branch.
  - **What the per-artifact split buys us.** Each artifact already has a distinct deploy primitive (npm publish vs `terraform apply` vs Safe bundle vs reproducible EIF + multisig). A single branch-to-env model would wrap them in a uniform shell that doesn't reflect the work — `release/*` would be doing real lifting only for the four "boring" artifacts (proxy, libs, scripts, infra) while every interesting artifact (contracts, TEE) is already gated elsewhere. Per-artifact tags surface the actual gates and keep `main` as the single linear history.
- **D4. Concurrency model.** GHA `concurrency: { group: deploy-${env}-${service}, cancel-in-progress: false }`. Cancel-in-progress is the GHA default for PR validation jobs (a newer commit obsoletes the older run); deploys must NOT cancel mid-flight because a half-applied CFN change-set is worse than a queued one. PR validations get `cancel-in-progress: true`; all `deploy-*` jobs get `cancel-in-progress: false` with a queue limit of 1.
- **D5. Secret model: GitHub OIDC → AWS IAM role.** No long-lived AWS keys in GitHub. One role per (env, service) with least-privilege permission scoped to that stack's resources. Long-lived secrets only for things GitHub Actions cannot federate to (e.g. npm publish tokens, multisig signer key — but multisig keys never sit in CI; they only sit in operator hardware wallets).
- **D6. Container registry: ECR (per env).** EIF images and proxy bundles are stored in ECR with immutable tags `oxide-tee:<gitsha>` and signed manifests. Each env has its own ECR repo to prevent cross-env image accidents.
- **D7. Multisig vehicle: Safe (formerly Gnosis Safe) on L1.** Battle-tested, ETH-native, no custody risk. Mainnet portal owner is a Safe; testnet portal owner is a Safe with project-team signers. The multisig threshold and signers are documented in `OPERATIONS.md` and `OWNERS.md` (a fresh doc).
- **D8. Static hosting: CloudFront + S3 + ACM.** For the public TEE registration UI and the predicate docs site. Both are static; no SSR; client wallet (RainbowKit/wagmi) calls the L1 directly.
- **D9. Observability backend: CloudWatch Metrics + Logs + Alarms.** Optional Grafana Cloud overlay for nicer dashboards later. Reason for CloudWatch first: it's the only system we can run "in the proper account with proper access controls" without a separate vendor.
- **D10. Wallet provider for L1 ops scripts in CI: a hot key in AWS Secrets Manager** for `dev` only. For `staging` and `prod`, deploy scripts produce *unsigned* tx bundles that operators sign via Safe Transaction Service. No CI ever holds a key that can move funds or change ownership on staging/prod.
- **D11. TEE source hash → portal version mapping.** A portal version is the tuple `(portalAddr, allowedPcr0Set)`. The allowedPcr0Set is the union of all PCR0s that the multisig has ever approved minus revocations. We publish, per portal, a `pcr0-registry.json` listing every approved PCR0 with its EIF build provenance (commit, builder runner ID, build log URL, build attestation signature). See §4.3 and Phase 3.
- **D12. Versioning & tagging: Changesets for routine artifacts; manual release helpers for contracts and TEE.** Mirrors D3's "routine vs consequential" split. The full model is in §3.5; the headline rules:
  - Routine artifacts (`@oxide/oxide-client`, `@oxide/tee-attestation`, `@oxide/tee-proxy`, `@oxide/scripts`, `@oxide/infra`, `@oxide/registration-ui`, `@oxide/predicate-docs`) are versioned by [Changesets](https://github.com/changesets/changesets). PR author drops a `.changeset/<slug>.md` declaring the bump kind (`major`/`minor`/`patch`) at PR time; a bot accumulates them and opens a "Version Packages" PR that bumps `package.json`s and tags on merge. Author never picks a version number.
  - Consequential artifacts — L1+L2 contracts (`contracts-v*`) and TEE EIF (`tee-v*`) — are tagged by a human release manager via `yarn release:contracts` / `yarn release:tee` helpers, with explicit confirmation and a no-op guard. The version number is human-picked. No bot ever creates a `contracts-v*` or `tee-v*` tag.
  - **Claude hooks enforce the changeset workflow during agent sessions** (see §3.5.4): a `Stop` hook blocks session end if any routine artifact was modified without a matching changeset entry, and a `PostToolUse` hook nudges Claude immediately after editing files under a routine-artifact path. Hooks live in `.claude/hooks/` next to the existing `check_design.sh`.

If any of D1–D12 are overruled, the phase tasks below shift accordingly but the phase structure stays the same.

---

## 3.5 Versioning & tagging

This section details D12. The split is **automated for routine artifacts, deliberately manual for consequential artifacts**, with Claude hooks enforcing the workflow during agent sessions.

### 3.5.1 Routine artifacts (Changesets-driven)

In scope: `@oxide/oxide-client`, `@oxide/tee-attestation`, `@oxide/tee-proxy`, `@oxide/scripts`, `@oxide/infra`, `@oxide/registration-ui`, `@oxide/predicate-docs`.

| Step                            | Actor                                           | Mechanism                                                                              |
| ------------------------------- | ----------------------------------------------- | -------------------------------------------------------------------------------------- |
| Declare bump kind at PR time    | PR author (or Claude on author's behalf)        | `.changeset/<slug>.md` with `@oxide/<pkg>: <major\|minor\|patch>` + a one-line summary |
| Lint that changeset exists      | CI gate (Phase 1) + Claude `Stop` hook (§3.5.4) | Both fail if a routine-artifact path is touched without a matching changeset           |
| Bump versions + write CHANGELOG | `changesets/action` bot                         | Maintains an open "Version Packages" PR that's always in sync with the queue           |
| Create + push tags              | merging the "Version Packages" PR               | Bot creates `client-v*`, `proxy-v*`, etc. tags on `main`                               |
| Deploy from tags                | per-artifact `cd-*-{staging,prod}.yml`          | See D3                                                                                 |
| Release-candidate flow          | `yarn changeset pre enter rc` cycle             | Produces `*-v*-rc*` tags → staging; `pre exit` graduates to bare semver → prod         |

Author never picks a version number. The only manual judgment is the *kind* of bump, which is reviewed in the same PR that introduces the change.

### 3.5.2 Consequential artifacts (manual release helpers)

In scope: L1+L2 contracts (`contracts-v*`), TEE EIF (`tee-v*`).

| Step                                        | Actor                            | Mechanism                                                                                                                                       |
| ------------------------------------------- | -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Edit `infra/contracts/manifests/<env>.json` | release manager via PR on `main` | Source of truth for *what* should be on-chain in each env                                                                                       |
| Run release helper                          | release manager                  | `yarn release:contracts <env>` or `yarn release:tee <env>`                                                                                      |
| Confirm diff + version                      | release manager                  | Helper prints diff (Safe bundle for contracts, draft `pcr0-registry.json` entry for tee), shows next semver, requires explicit `y` confirmation |
| Create signed tag                           | helper                           | `git tag -s contracts-v1.4.0 <sha>` then `git push origin contracts-v1.4.0`                                                                     |
| CD workflow triggers                        | GHA                              | Posts Safe proposal (`cd-contracts-prod-propose.yml`) or builds reproducible EIF (`release-tee.yml`)                                            |
| Execute on-chain                            | multisig signers                 | Safe UI + hardware wallets; never CI                                                                                                            |

No-op guards in the helpers (and re-asserted in CI):
- `contracts-v*` fails if the manifest is byte-identical to the last successful `contracts-v*` deploy for that env.
- `tee-v*` fails if the resulting PCR0 is already present in the active set for that env (verified after the EIF build).

### 3.5.3 Where versions live

| Artifact                           | Source-of-truth version                                                                                                                                         | Bumped by                       |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| npm libs + TS workspaces           | `<workspace>/package.json`                                                                                                                                      | Changesets                      |
| Proxy / scripts / UI workspaces    | `<workspace>/package.json` (same field; published as Docker tag, S3 key, etc. — not to npm for the non-lib ones)                                                | Changesets                      |
| Terraform modules (`@oxide/infra`) | `terraform/package.json` (private; exists for Changesets discovery only). The Terraform code itself lives under `terraform/modules/**` and `terraform/envs/**`. | Changesets                      |
| L1 + L2 contract deploy state      | `infra/contracts/manifests/<env>.json`                                                                                                                          | Human PR                        |
| Contract release event             | `contracts-v*` git tag                                                                                                                                          | `yarn release:contracts` helper |
| EIF (per env)                      | `tee-v*` git tag + resulting PCR0 in `pcr0-registry.json`                                                                                                       | `yarn release:tee` helper       |

### 3.5.4 Claude hooks (the heart of "Claude manages changesets as it works")

Two hooks land in `.claude/hooks/` alongside `check_design.sh`. Both are wired into `.claude/settings.json`.

**Hook 1 — `Stop` hook: `.claude/hooks/check_changesets.sh`.** Modeled directly on `check_design.sh`. On session end:

1. Run `git status --porcelain` to enumerate dirty paths (staged + unstaged + untracked).
2. Map each path to a routine artifact via a static table:
   - `yarn-project/tee-proxy/**` → `@oxide/tee-proxy`
   - `yarn-project/oxide-client/**` → `@oxide/oxide-client`
   - `yarn-project/tee-attestation/**` → `@oxide/tee-attestation`
   - `yarn-project/tee/**` → `@oxide/tee` (also flagged by `check_design.sh`; both gates must pass)
   - `yarn-project/scripts/**` → `@oxide/scripts`
   - `terraform/**` → `@oxide/infra`
   - `apps/registration-ui/**` → `@oxide/registration-ui`
   - `apps/predicate-docs/**` → `@oxide/predicate-docs`
3. For each affected routine artifact, verify at least one file under `.changeset/*.md` mentions that package by `@oxide/<name>`. Skip the check if the *only* change to the artifact is under `**/*.test.ts`, `**/*.test.sol`, or `**/__snapshots__/**` (doc/test-only paths). Skip the check entirely if `.changeset/README.md` is the only changeset file (initial setup).
4. If any routine artifact is dirty but unmatched: exit `2` with stderr explaining which package(s) need a changeset and the exact command (`yarn changeset`). Exit `2` from a `Stop` hook is treated as user feedback by Claude and blocks the "session is done" signal — the same mechanism `check_design.sh` already uses.
5. **Contracts and TEE source paths are intentionally NOT in the table.** Those paths are handled by `check_design.sh` + the manual release helpers. The changeset hook would emit a false positive otherwise.

**Hook 2 — `PostToolUse` hook on `Edit|Write`: `.claude/hooks/suggest_changeset.sh`.** Runs after every Claude file edit. If the edited path matches a routine-artifact glob AND no changeset exists yet for that package in this working tree, emit an *informational* message to Claude (exit `0`, just stderr text) suggesting `yarn changeset` and reminding it which package the file belongs to. This is a *nudge*, not a block, so Claude can keep coding without thrashing. The `Stop` hook is the real gate.

**Hook wiring in `.claude/settings.json`:**

```jsonc
{
  "hooks": {
    "Stop": [
      { "command": ".claude/hooks/check_design.sh", "description": "DESIGN.md sync gate" },
      { "command": ".claude/hooks/check_changesets.sh", "description": "Changesets sync gate" }
    ],
    "PostToolUse": [
      { "matcher": "Edit|Write", "command": ".claude/hooks/suggest_changeset.sh \"$FILE_PATH\"", "description": "Nudge to add a changeset when editing routine-artifact files" }
    ]
  }
}
```

**Why hooks and not just CI:** the CI gate (Phase 1.11) catches the missing changeset at PR time, but by then Claude has already returned to the user and the iteration loop is long. The `Stop` hook catches it before Claude declares "done", which keeps the agent loop short. The `PostToolUse` nudge catches it even earlier — at the moment of edit, when Claude can act on it without re-deriving context. Both hooks together mean a typical Claude session for a routine artifact ends with the changeset already added and `yarn changeset status` clean.

### 3.5.5 Tag protection rulesets

GitHub branch/tag rulesets enforce who can push which tag prefix:

| Tag pattern                                                                  | Allowed pushers                                      | Notes                                                   |
| ---------------------------------------------------------------------------- | ---------------------------------------------------- | ------------------------------------------------------- |
| `client-v*`, `attestation-v*`, `proxy-v*`, `scripts-v*`, `infra-v*`, `ui-v*` | `operators` team (incl. Changesets bot identity)     | Routine; bot creates these on Version Packages PR merge |
| `contracts-v*`                                                               | `release-managers` team (subset of multisig signers) | Manual helper-driven                                    |
| `tee-v*`                                                                     | `release-managers` team                              | Manual helper-driven                                    |
| Anything else                                                                | nobody                                               | Fail closed                                             |

All tags must be signed (verified by GHA on workflow start; unsigned tags abort the workflow before any deploy action).

### 3.5.6 Sanity gates in CI (independent of who tagged)

- Tag must point at a SHA reachable from `main` (no stale-branch tagging).
- A bare-semver prod tag must have a passing `-rc*` workflow run on the same SHA (asserted via `gh run list --commit <sha> --workflow cd-<artifact>-staging.yml`).
- `contracts-v*` no-op guard re-asserted in CI even though the helper checks too.
- `tee-v*` no-op guard re-asserted after the EIF build (the helper guesses the PCR0; the build confirms it).

---

## 4. TDD methodology for infra and devops work

The default `/tdd` cycle is "write a failing test, make it pass, refactor, verify". For devops that means:

### 4.1 Test layer per artifact

| Artifact                        | RED layer                                                                                                                      | GREEN                          | IMPROVE                   | VERIFY                                                                                                    |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------ | ------------------------- | --------------------------------------------------------------------------------------------------------- |
| Terraform module                | `terraform plan -out` JSON-parse asserts the wrong resource set; `tflint` / `tfsec` / `Checkov` / OPA-Conftest policy violates | implement module               | extract submodule         | `terraform plan` clean against a golden snapshot, all policy bundles green, `terraform validate` succeeds |
| GHA workflow                    | `act` local run fails or workflow-syntax linter fails                                                                          | write workflow                 | extract reusable workflow | round-trip on a PR branch; verify required-checks pass                                                    |
| Deploy script                   | shellcheck + bats test fails                                                                                                   | write script                   | extract helpers           | dry-run on dev env                                                                                        |
| Smoke test (post-deploy)        | smoke check returns non-zero on intentionally broken env                                                                       | bring env up                   | extract assertion helper  | run against fresh deploy of every env                                                                     |
| HA scenario (e.g. kill enclave) | chaos test fails because no failover                                                                                           | implement ASG + warm standby   | tune drain order          | re-run chaos test, verify recovery SLO                                                                    |
| Dashboard widget                | metric-fixture test asserts `0 datapoints == alarm`                                                                            | wire metric publish            | tune threshold            | publish a synthetic event, watch alarm trip                                                               |
| Runbook                         | tabletop exercise reveals missing step                                                                                         | author runbook                 | revise after dry-run      | annual drill                                                                                              |
| Operations UI                   | playwright e2e fails on golden path                                                                                            | build pages                    | extract components        | playwright against staging                                                                                |
| Multisig flow                   | hardhat fork test fails (`onlyOwner` reverts)                                                                                  | propose tx to Safe, sign, exec | extract proposal helper   | mainnet fork-test of the actual proposal calldata                                                         |

### 4.2 Coverage gates we enforce in CI

- TS workspaces: `jest --coverage` ≥ 80% lines + branches (separate `coverageThreshold` per workspace because the e2e workspace measures different things than the lib workspaces).
- Solidity: `forge coverage --report lcov` ≥ 80% lines on `l1-contracts/src/oxide/**` (excluding `mocks/**`). The forge IR coverage path is required because of inlining.
- Noir: `nargo test` must run + pass; coverage tooling for Noir is immature so we rely on per-path assertion presence reviewed manually.
- IaC: 100% of Terraform modules have at least one `terraform plan` JSON-snapshot test + clean tflint/tfsec/Checkov + a matching OPA/Conftest policy bundle; HA modules additionally have a chaos test in `terraform/test/chaos/**`.
- Smoke tests: every deploy job ends with a `smoke` step that exits non-zero if the freshly-deployed env doesn't pass `scripts/post_deploy/smoke.ts`.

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

**Goal.** Onboard `oxide-dev` (the existing `Aztec Enclave` account `694559095512`, adopted in place) with a state backend, account baseline, OIDC trust to GitHub, and GHA repo prerequisites. Staging/prod sub-accounts deferred.

**Dependencies.** D1–D5 and D12 ratified. AWS CLI profile `oxide` configured for the `AdministratorAccess` SSO session into `694559095512` (already verified working). No admin coordination needed for Phase 0; Joe is looped in only when Phase 2 / Phase 10 need new sub-accounts.

**Tasks (TDD-discipline).**

0.1 Setup: optionally set the account alias to `oxide-dev` (`aws iam create-account-alias --account-alias oxide-dev --profile oxide`) for cosmetic clarity in the SSO portal. RED: write a `terraform plan -out plan.bin` + `terraform show -json plan.bin | jq` assertion test that fails until oxide's `terraform/bootstrap/` module stands up *inside `oxide-dev` (`694559095512`, region `us-east-1`)*: (a) the S3 state-backend bucket (`oxide-tfstate-<account-id>`, versioned, encrypted with the KMS key from this same apply) + DynamoDB lock table (`oxide-tfstate-locks`) + KMS key; (b) account-baseline configuration via `terraform/modules/oxide-account/` (mandatory account tags, default-encryption-on-everything, regional config, `CrossAccountObservabilityViewer` role placeholder for the future observability account to assume). The module deliberately scopes itself to *workload-side* settings only — it does NOT touch the Org root, OUs, Identity Center, account creation, or org-level CloudTrail (the org-level `aztec-ca-sentinel` trail in `eu-west-2` already covers audit). GREEN: implement `terraform/bootstrap/`; do the first apply against local state using the `AWS_PROFILE=oxide` SSO session, then `terraform init -migrate-state` to move state into the S3 bucket that same apply just created. IMPROVE: parameterize `oxide-account/` on account-id so staging/prod (Phase 2 / Phase 10) reuse the same shape via the same `terraform apply`. **Existing CFN stacks to leave alone:** `oxide-tee-test` (the live test rig — Phase 4 migrates it) and `StackSet-AWS-QuickSetup-SSM-*` (managed from the Org mgmt account; not ours to modify).
0.2 RED: write a workflow-syntax test (`actionlint`) that requires every workflow to declare `permissions: read-all` at top level and only widen per-job. GREEN: add a `.github/workflows/_meta/lint-workflows.yml` that enforces this. IMPROVE: extract to a reusable workflow.
0.3 RED: write a bats test that calls `aws sts get-caller-identity` via the OIDC role-assumption helper and fails until the trust policy is correct. GREEN: add `terraform/modules/github-oidc/` to mint the GitHub OIDC provider in the `oxide-dev` sub-account and a per-service IAM role (one per pipeline that needs AWS access from CI). The module takes an account-id parameter so it can be reused as-is in staging/prod when those accounts land. The OIDC trust policy is scoped to the oxide GitHub repo + specific workflow/branch refs (not `*`). VERIFY: in a dummy PR, hit the dev role from GHA and see the identity.
0.4 RED: write a forbid-secrets test (`gitleaks` config in CI) that fails on plaintext keys. GREEN: configure gitleaks for the repo, allow-list the known `BRIDGE_CONSTANT_SECRET_HASH = 0x1f8eff…` constant explicitly. IMPROVE: pre-commit hook locally.
0.5 RED: write a `terraform plan` assertion test that demands a `terraform/modules/env-registry/` module emitting a JSON file (per env) that lists `local | dev | staging | prod` with their account IDs + L1 chain + L2 chain. GREEN: implement the module; the emitted JSON is published as a Terraform `output` and copied into `yarn-project/scripts/src/generated/env-registry.json` by a `terraform output -json env_registry > …` post-apply step. IMPROVE: codegen TS types for the rest of the workspace to import (`scripts/codegen/env-registry.ts`).
0.6 Document the topology in a new `infra/README.md`. (Doc-only task; no test.)
0.7 RED: write a bats test for `.claude/hooks/check_changesets.sh` that asserts: (a) clean working tree → exit 0; (b) modified file under `yarn-project/tee-proxy/src/**` with no matching changeset → exit 2 with the expected message; (c) same modification *with* `.changeset/<slug>.md` containing `@oxide/tee-proxy: minor` → exit 0; (d) test-only modification (`*.test.ts`) under a routine path → exit 0. GREEN: implement `check_changesets.sh` modeled on `check_design.sh` (same exit-code semantics, same stderr-as-feedback contract). IMPROVE: extract the path→package mapping to a static `.claude/hooks/routine_artifacts.tsv` so the hook and the CI gate (Phase 1.11) share the table.
0.8 RED: write a bats test for `.claude/hooks/suggest_changeset.sh` that asserts editing a routine-artifact path emits the nudge to stderr and exits 0 (informational, never blocking). GREEN: implement. VERIFY: wire both hooks into `.claude/settings.json` under `Stop` and `PostToolUse` matchers per §3.5.4; round-trip a Claude session that touches `yarn-project/tee-proxy/src/index.ts` without adding a changeset and confirm the session is blocked at end.

**Deliverables.**

- New `terraform/` directory at repo root with `terraform/envs/{dev,staging,prod}/`, `terraform/modules/`, and `terraform/package.json` (`@oxide/infra`, `private: true`, exists for Changesets discovery; the actual Terraform code is the artifact). Hooked into `bootstrap.sh` so `./bootstrap.sh` runs `terraform fmt -check` + `terraform validate` across all envs.
- S3 state backend bucket + DynamoDB lock table + KMS key in `oxide-dev` (`694559095512`, `us-east-1`); state-key prefix `oxide/<env>/terraform.tfstate`. Bootstrap state migrated from local into S3 on first apply. (Plan: revisit moving the state backend into a dedicated `oxide-shared` services account in Phase 4 if/when that account is requested from aztec-labs.)
- `oxide-dev` baselined via `terraform/modules/oxide-account/` (the account already existed as `Aztec Enclave`; this adopts it). The Org root, Identity Center, and org-level CloudTrail remain aztec-labs-owned and untouched. `oxide-staging` and `oxide-prod` requested from `joe@aztec-labs.com` and onboarded later (Phase 2 / Phase 10) using the same module.
- OIDC role per env account, callable from GHA.
- `.github/workflows/_meta/lint-workflows.yml` + `gitleaks.yml` running on every PR.
- `.claude/hooks/check_changesets.sh` + `.claude/hooks/suggest_changeset.sh` + `.claude/hooks/routine_artifacts.tsv` + updated `.claude/settings.json`.
- `infra/README.md` describing the layout.

**Verification.**

- A test PR can assume the dev OIDC role and call `aws sts get-caller-identity`.
- `terraform plan` against each env is clean (no drift) and idempotent.
- A planted secret in a test branch is caught by gitleaks.

{
  "cd-infra-dev" = "arn:aws:iam::694559095512:role/oxide-cd-infra-dev"
  "ci-readonly-dev" = "arn:aws:iam::694559095512:role/oxide-ci-readonly-dev"
}


**Risks.**

- Adopting an existing account means existing resources (the `oxide-tee-test` CFN stack, its EC2/IAM role, the `StackSet-AWS-QuickSetup-SSM-*` stacks) coexist with Terraform-managed resources. Mitigation: Terraform manages only NEW resources during Phase 0–3; the pre-existing CFN stack is `terraform import`-ed in Phase 4 with the behavior-equivalence test as the gate. Until then, document the boundary in `terraform/bootstrap/README.md` so nobody manually nukes the CFN stack thinking it's stale.
- The state-backend bootstrap is the riskiest oxide-controlled step: local state holds the *only* knowledge of the bucket+lock-table until migration succeeds. Mitigation: commit the bootstrap module's `.terraform.lock.hcl` early, keep the local `terraform.tfstate` out of git but back it up to a private location (e.g. `aws s3 cp` into a personal bucket, or encrypted to ops-team key) before running `init -migrate-state`, and document the recovery path in `terraform/bootstrap/README.md`.
- OIDC trust policy bugs are easy to write and produce confusing "access denied" failures; the bats test in 0.3 is the only thing that catches them early.
- aztec-labs SCPs (Org has `FeatureSet=ALL` with SCPs enabled) may silently deny actions we'd otherwise expect to succeed. Surface any unexpected `Deny` early by running 0.1's GREEN apply end-to-end before assuming the baseline module is "right"; ask Joe if anything blocks us.

---

### Phase 1 — CI (PR validation)

**Goal.** Every PR runs the full correctness matrix and the format/lint matrix.

**Dependencies.** Phase 0 (just the actionlint enforcement is helpful; phase 1 can otherwise run standalone).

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
1.10 RED: open a PR that modifies `yarn-project/tee-proxy/src/**` without adding a matching `.changeset/*.md` entry; CI must fail. GREEN: add `.github/workflows/ci-changesets.yml` that reuses `.claude/hooks/routine_artifacts.tsv` (the same table the `Stop` hook uses) to compute the diff and assert a matching changeset. Use the official `changesets/changesets-cli` action where it makes sense. The wording must match the Claude `Stop` hook so authors see one consistent message. IMPROVE: allow PR description override `[skip-changeset]` for doc-only / test-only / chore PRs and require a justification line, mirroring `[skip-design]` from 1.9.
1.11 Required checks: configure branch protection on `main` to require all of the above plus a `ci-required` umbrella job that depends on them. Concurrency: `concurrency: { group: pr-${{ github.ref }}, cancel-in-progress: true }` on all PR-validation workflows.

**Deliverables.**

- `.github/workflows/ci-*.yml` for format, lint, jest, forge, e2e, noir, design-sync.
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

### Phase 2 — CD for non-TEE services

**Goal.** Every PR merged to `main` deploys the non-TEE services to dev; per-artifact tags on `main` (`<artifact>-v*-rc*` for staging, `<artifact>-v*` for prod) drive staging and prod.

Non-TEE services (everything where the binary is *not* the EIF) for which "deploy" is meaningful:

- The TS client SDK (`@oxide/oxide-client`) — publish to npm under the `dev` dist-tag on every merge to `main`; promote to a real semver via the `client-v*` tag.
- The TEE-attestation library (`@oxide/tee-attestation`) — same.
- The ops scripts (`@oxide/scripts`) — published as a Docker image so operators can run them without a local TS toolchain; also ships as an npm package for in-repo use.
- The TEE proxy bundle (`@oxide/tee-proxy`) — published as a tarball + Docker image to ECR per env (because the host pulls it).
- The TEE attestation static-asset HTML (registration UI, predicate docs) — deployed to S3 + CloudFront (see Phase 7 and 8 for the actual pages; this phase wires the deploy pipeline they'll plug into).
- The Terraform-managed infra (`@oxide/infra`, code under `terraform/`) — `terraform apply` against the dev env on every merge to `main`; staging/prod via tag.

Note: L1 + L2 contract deploys are *not* "every-PR" deploys (see §1.4); they have their own gated flow per env, covered separately in Phase 2.5.

**Dependencies.** Phase 0, Phase 1 (need OIDC roles + green CI gate).

**Tasks (TDD-discipline).**

2.1 RED: write a workflow that deploys infra to dev and asserts via smoke that the resulting state matches an expected output schema. Test fails because no workflow exists. GREEN: `.github/workflows/cd-infra-dev.yml` runs `terraform init` → `terraform plan -out plan.bin` → `terraform apply plan.bin` against the dev env (workspace `oxide-dev`) on every push to `main` whose changes include `terraform/**`. The job assumes the OIDC role minted in Phase 0.3 and uses the shared S3 backend. IMPROVE: emit a deploy event to CloudWatch via a small post-apply lambda invoked from the workflow.
2.2 RED: write a smoke test that checks the dev ECR repos exist and are private. GREEN: `terraform/modules/ecr` creates `oxide-tee`, `oxide-tee-proxy`, and `oxide-scripts` ECR repos with immutable-tag policy and lifecycle rules (retain last N `<sha>` / `<sha>-dev` tags, and retain *forever* anything matching the release-tag patterns: `<artifact>-v*`, `tee-v*-pcr0-*`).
2.3 RED: write a workflow that publishes `@oxide/oxide-client` to npm with a `dev` dist-tag on every merge. Test fails until the workflow exists. GREEN: `.github/workflows/cd-libs-dev.yml`. VERIFY: `npm view @oxide/oxide-client@dev` returns the latest sha-stamped version.
2.4 Same for `@oxide/tee-attestation`. (Independent of 2.3, can ship in parallel.)
2.5 RED: write a docker-image smoke that checks `oxide-scripts:latest-dev` exists in dev ECR. GREEN: `.github/workflows/cd-scripts-dev.yml` builds and pushes. IMPROVE: cosign-sign the image.
2.6 RED: write a tarball-checksum smoke test against the dev S3 bucket where `oxide-tee-proxy.tar.gz` should land. GREEN: `.github/workflows/cd-proxy-dev.yml` builds, tars, uploads, emits checksum. NOTE: the proxy is also what `enclave/aws/deploy.sh` ships during a TEE deploy; this phase decouples the proxy from the TEE so the proxy can iterate independently.
2.7 RED: post-deploy smoke. `scripts/post_deploy/smoke.ts` calls the dev TEE proxy `GET /health`, exercises a deposit→claim→balance check against the dev portal, and exits non-zero on any failure. RED until written; GREEN by implementing it; tied into every `cd-*-dev.yml` workflow's last step.
2.8 Staging variants of 2.1–2.7, each triggered by its own artifact-scoped release-candidate tag on `main` (`proxy-v*-rc*`, `client-v*-rc*`, `attestation-v*-rc*`, `scripts-v*-rc*`, `infra-v*-rc*`, `ui-v*-rc*`). Same concurrency rules. No human approval on staging — the rc tag *is* the gate; the `-rc*` suffix is what distinguishes "I want this on staging" from "I want this on prod". The tag-protection ruleset on the repo restricts who can push each tag prefix (the operator group for non-TEE artifacts; the multisig signer group for `contracts-v*` and `tee-v*`).
2.9 Prod variants of 2.1–2.7, triggered by the matching bare-semver tag on `main` (e.g. `proxy-v1.4.0`), gated by GHA `environment: prod` with required reviewers (the multisig signers' GitHub identities). Tag must point at a SHA that has already gone through a successful `-rc*` deploy to staging — `cd-*-prod.yml` asserts this by checking the existence of a passing staging workflow run for the same SHA before proceeding.
2.10 RED: a forced-failure test of "two pushes to main land within 30s". Expected behavior: both deploys queue, second runs after first finishes, neither is cancelled. GREEN: confirm `concurrency: { group: deploy-dev-${service}, cancel-in-progress: false }` is set correctly and runs serialize. IMPROVE: add a workflow-level lock test using a `dispatch` matrix.
2.11 RED: stand up Changesets. Test: a PR that adds `.changeset/<slug>.md` with `@oxide/tee-proxy: minor` and is merged to `main` results in the bot opening (or updating) a "Version Packages" PR that bumps `yarn-project/tee-proxy/package.json` accordingly. Currently fails because Changesets isn't installed. GREEN: install `@changesets/cli`, run `yarn changeset init`, configure `.changeset/config.json` to manage exactly the routine-artifact workspaces listed in §3.5.1 (and *exclude* `@oxide/end-to-end-oxide`, `@oxide/tee-enclave`, `@oxide/tee-local`, `@oxide/escape-door-proof`, `@oxide/tee` — these are not independently released), set `linked: []`, set `access: "public"` for the libs, set `commit: false` (we want the bot's PR, not autocommit). Add `.github/workflows/cd-release-pr.yml` running `changesets/action` on every push to `main`. IMPROVE: a `yarn changeset status --since=origin/main` gate that's run from `ci-changesets.yml` to surface the diff in PR checks.
2.12 RED: integration test of the release-train helper. `scripts/release/train.ts --dry-run` reads the open "Version Packages" PR, lists per-artifact bumps, and prints the tag set that would result. Test asserts the tag set is non-empty when the queue is non-empty and empty otherwise. GREEN: implement the helper. (The non-dry-run mode of `train.ts` is the routine release flow — it just merges the Version Packages PR and waits for the bot to push tags. For most releases the bot does this without `train.ts`; the helper is for coordinated multi-artifact pushes that need atomicity.)

**Phase 2.5 — L1 + L2 contract deploys (special-case).**

These are not "every-merge deploys" because the resulting contract is immutable. Plan:

- `dev`: every merge to `main` deploys a *fresh* bridge to a `dev-${sha}` portal address, then publishes the addresses to a CloudWatch parameter / SSM Parameter Store path `/oxide/dev/portal/${sha}`. Old dev bridges are not torn down (they're testnet only and cheap); a janitor cron prunes anything older than 14 days.
- `staging`: a `contracts-v*-rc*` tag on `main` triggers a Safe proposal job that produces a transaction bundle from `infra/contracts/manifests/staging.json` (the manifest is the declarative target state and is edited via PR on `main`). The bundle is posted to the staging Safe Tx Service; 2-of-3 staging signers execute. CI never deploys staging contracts directly — even staging is multisig-gated, because contract addresses are durable and a botched staging deploy poisons every downstream rehearsal. If the manifest is unchanged versus the on-chain state, the workflow produces an empty bundle and emits a "no-op" annotation.
- `prod`: a `contracts-v*` tag on `main` triggers the same job against `infra/contracts/manifests/prod.json`, this time wrapped by GHA `environment: prod` reviewer approval and posting to the prod Safe Tx Service. CI never deploys to mainnet directly.

RED: a forge fork-test of `produce_prod_deploy_bundle.ts` against a mainnet fork asserts the bundle, when executed by the Safe, results in the expected contract addresses and storage. GREEN: implement the bundle producer. VERIFY: run on staging Safe first as a rehearsal.

2.5.x RED: integration test of `yarn release:contracts <env>` (the manual release helper from §3.5.2). Tests: (a) helper refuses if `infra/contracts/manifests/<env>.json` is byte-identical to the last released state for that env; (b) helper refuses if the working tree is dirty or HEAD isn't on `main`; (c) helper produces a signed tag of the form `contracts-v<semver>` pointing at `HEAD` and pushes it; (d) the resulting tag triggers `cd-contracts-{staging,prod}-propose.yml` end-to-end against a mainnet fork. GREEN: implement `yarn-project/scripts/src/release/release_contracts.ts`. The helper is the *only* sanctioned way to create a `contracts-v*` tag; the tag-protection ruleset (§3.5.5) enforces this on the GitHub side.

**Verification.**

- A merge to `main` produces a deployed dev bridge, a new portal address logged to Parameter Store, the dev TEE proxy talking to it, all of `@oxide/oxide-client@dev`, `@oxide/tee-attestation@dev`, `oxide-scripts:latest-dev` updated, and the smoke test green.
- A `<artifact>-v*-rc*` tag on `main` deploys the matching artifact to staging; cross-artifact rcs (e.g. `proxy-v1.4.0-rc1` + `client-v1.4.0-rc1`) are independent and can be released independently.
- A `contracts-v*-rc*` tag posts a Safe proposal to the staging Safe; staging multisig executes.
- A `contracts-v*` tag posts a Safe proposal to the prod Safe and *does not* execute on mainnet.

**Risks.**

- npm publish requires an npm token. That's the one long-lived secret. Store in GH org secrets, restrict to publishing workflows only.
- The contract-deploy bundle producer needs careful TDD because a malformed Safe tx is a silent expensive failure on mainnet.

---

### Phase 3 — TEE versioning + release strategy

**Goal.** A reproducible, attestable, multisig-approved TEE release flow. PR-merging is *not* a TEE deploy; a tagged release is.

**Dependencies.** Phase 0, Phase 1, Phase 2 (need ECR + smoke infra).

#### 3.1 Per-portal-version mapping

A *portal version* is `(portalAddress, allowedPcr0Set)` plus the bridge-context tuple (`l2Token`, `chainId`, `rollupVersion`). The allowedPcr0Set is the union of all PCR0s ever approved on that portal minus revocations. We do not version "the TEE code" in isolation — there is no such thing as a TEE binary that targets multiple portals (different bridge-context ⇒ different PCR0 ⇒ different artifact).

For every (portal, PCR0) pair we publish a `pcr0-registry.json` manifest:

```jsonc
{
  "portal": "0xPORTAL",
  "chainId": 1,
  "l2Token": "0xL2TOKEN",
  "rollupVersion": "0xROLLUP",
  "entries": [
    {
      "pcr0": "0xPCR0_AAAA",
      "pcr0Hash": "0xKECCAK_PCR0_AAAA",
      "addedAtBlock": 12345,
      "approvedBySafeTx": "0xSAFE_TX_HASH",
      "buildProvenance": {
        "commit": "github.com/aztec-labs-eng/oxide@SHA",
        "builderRunner": "self-hosted-nitro-runner-1",
        "githubRunId": 123456,
        "eifSha256": "0xEIF_SHA256",
        "measurementsJsonSha256": "0xMEAS_SHA",
        "attestationDoc": "ipfs://Qm…",   // signed by builder-key
      },
      "status": "active" | "revoked",
      "revokedAtBlock": null,
      "revokedBySafeTx": null
    }
  ]
}
```

This manifest is the source of truth for "what enclaves can sign for this portal". CI publishes it to a *public* S3 bucket (`s3://oxide-pcr0-registry-${env}/`) with read-only public ACL behind CloudFront. Verifiers fetch it, hash the listed PCR0s, and compare against `approvedPcr0` on the portal contract. Discrepancies are flagged loudly.

#### 3.2 Reproducible EIF build

3.2.1 RED: `enclave/test/reproduce.sh` builds the EIF twice and asserts byte-identical EIF + measurements. Currently fails because Dockerfile pulls `node:24-slim` without a digest pin. GREEN: pin all `FROM` statements by digest, set `SOURCE_DATE_EPOCH`, pin `nsm-attest` build tooling, freeze CRS download (already done — CRS is fetched once during build and is bit-stable). IMPROVE: capture build-arg fingerprint into `measurements.json` for forensic clarity.

3.2.2 RED: two-runner build test. GREEN: schedule a matrix across two self-hosted Nitro runners; assert identical PCR0. (This requires `terraform/modules/nitro-runner-asg/` to provision a Nitro-capable self-hosted GHA runner ASG.)

3.2.3 RED: bridge-context determinism test. Build with two different bridge-context tuples and assert PCR0 differs. (This guarantees the bridge-context arg is actually flowing into PCR0.) GREEN by construction (already true per the Dockerfile design); test is a regression guard.

#### 3.3 Release pipeline

3.3.1 The release workflow (`.github/workflows/release-tee.yml`) is triggered by a `tee-v*` tag on `main` (`tee-v*-rc*` deploys to staging via the rolling-upgrade orchestration in §5.1.4; bare `tee-v*` deploys to prod after multisig approval). `tee-v*` is its own tag namespace, distinct from `contracts-v*` and from the per-service tags in Phase 2, because the EIF release artifact is fundamentally different (reproducible build + measurement attestation + multisig proposal) and its lifecycle is decoupled from contract releases. Steps:

  1. Verify the tag is signed (require commit signing).
  2. Build the EIF on a self-hosted Nitro runner for each `(env)` in scope.
  3. Capture `measurements.json` and `oxide-tee.eif`.
  4. Compute `eifSha256` and `measurementsJsonSha256`.
  5. Sign a build-provenance attestation with a builder key (one per env, in AWS KMS).
  6. Push EIF to ECR `${env}` repo with tag `tee-v${ver}-pcr0-${pcr0_short}`.
  7. Post the `pcr0-registry.json` update *as a PR against the public registry repo* (NOT autocommitted): a human reviews the PR before publish.
  8. Emit a Safe proposal `setApprovedTeePcr0(keccak256(pcr0), true)` against the portal owner Safe.
  9. Post Slack/email notification with the proposal link + the PR link.

3.3.2 RED: a hardhat fork test asserts that, given the Safe proposal calldata produced in step 8, executing it on a forked portal results in the new PCR0 being approved. GREEN: implement the proposal producer.

3.3.3 RED: an integration test that, given a freshly published EIF, an operator can run `enclave/aws/deploy.sh --version tee-v${ver}` and the host pulls the right EIF from ECR (vs. building locally), the resulting enclave's `getAttestation` returns a PCR0 that matches the registry entry. GREEN: extend `enclave/aws/deploy.sh` with a `--version` mode that pulls from ECR instead of `docker save`-ing a local image.

3.3.4 RED: integration test of `yarn release:tee <env>` (the manual release helper from §3.5.2). Tests: (a) helper refuses if the working tree is dirty or HEAD isn't on `main`; (b) helper refuses if the current bridge-context tuple under that env's manifest has not changed in a way that would produce a new PCR0 (compares against the last `tee-v*-pcr0-*` ECR tag for that env); (c) helper produces a signed tag of the form `tee-v<semver>` (or `tee-v<semver>-rc<n>` for staging) and pushes it; (d) the tag triggers `release-tee.yml`; (e) the resulting PCR0 differs from any active PCR0 in `pcr0-registry.json` for that env, otherwise the workflow aborts with a "nothing to release" annotation. GREEN: implement `yarn-project/scripts/src/release/release_tee.ts`. Tag-protection ruleset (§3.5.5) restricts `tee-v*` to the `release-managers` team.

#### 3.4 Operator approval flow

A new TEE PCR0 becomes *active* on a portal only after the multisig executes the `setApprovedTeePcr0` proposal. We document the policy:

- Old PCR0s are revoked *only after* a grace period (default 14 days) during which both old and new are active, allowing in-flight operations to drain.
- The revocation is a separate Safe proposal `setApprovedTeePcr0(oldPcr0Hash, false)`, scheduled at the end of the grace period via a calendar reminder (not on-chain).

#### 3.5 Concurrency

- A `tee-v*` tag triggers exactly one release workflow. `concurrency: { group: release-tee, cancel-in-progress: false }`. A second `tee-v*` tag queues until the first completes.
- A `cd-tee-dev.yml` for the *dev* env can be cancelled-in-progress safely because dev re-deploys are cheap and re-runnable.

**Deliverables.**

- Reproducible EIF build with two-runner determinism test passing.
- `release-tee.yml` workflow.
- `pcr0-registry.json` manifest format + public S3 bucket + verifier CLI (`yarn workspace @oxide/scripts ops:verify-pcr0-registry`).
- `enclave/aws/deploy.sh --version tee-v…` mode that pulls from ECR.
- TDD test suite under `enclave/test/` covering 3.2.1–3.2.3.
- Documented operator approval flow in `OPERATIONS.md`.

**Verification.**

- Tagging `tee-v1.0.0` produces an EIF in ECR, a registry PR, a Safe proposal, and a Slack ping.
- After multisig execution, the dev portal allows the new PCR0; the dev enclave (already running on the new EIF via `--version`) passes `register_enclave.ts` end-to-end.
- The verifier CLI confirms the registry and the on-chain `approvedPcr0` set agree.

**Risks.**

- Build reproducibility is hard. Common leak sources: timestamps, hostnames, random readdir order, build-arg ordering, `apt`/`dnf` package upgrades during build (we pin via digest on `node:24-slim` but base AL2023 packages on the *host* could matter). Plan to spend real time finding leaks.
- Two-runner determinism could be impossible to achieve if `nitro-cli build-enclave` is itself non-deterministic across kernel versions. Fallback: pin builder runners to a single AMI image and treat single-runner determinism as the gate, while documenting the risk.

---

### Phase 4 — IaC consolidation

**Goal.** Everything we run on AWS is managed by the `terraform/` modules. The old `enclave/aws/stack.yaml` CloudFormation file is migrated and removed (with a behavior-equivalence test as the gate).

**Dependencies.** Phase 0 (Terraform workspace + state backend + Org enrollment in place), Phase 1 (CI runs).

**Tasks.**

4.1 RED: pin the current `enclave/aws/stack.yaml` deployed-state by running `terraformer import` against the live dev box and snapshotting the `terraform plan` diff. GREEN: hand-port the resources into `terraform/modules/nitro-host/` until the diff is empty (or knowingly improved with explicit before/after notes). VERIFY: `terraform apply` against a throwaway account, then run the existing `enclave/aws/deploy.sh` against it; smoke must pass.

4.2 Add modules for: ECR repos (`terraform/modules/oxide-ecr/`), S3 buckets (proxy bundles, pcr0-registry, registration UI, predicate docs), CloudFront distributions, ACM certs, Route53 records, SSM Parameter Store paths, Secrets Manager entries (`terraform/modules/secrets/`), the observability cross-account role.

4.3 RED: tflint + tfsec + Checkov + OPA-Conftest policy bundles clean across all modules (treat S3-without-encryption, IAM-wildcard-action, public-bucket, missing-VPC-flow-logs, etc. as errors). GREEN: tighten IAM, enable bucket logging, enable CloudTrail. IMPROVE: extract `terraform/modules/secure-bucket/` and `terraform/modules/secure-role/`.

4.4 Add a `terraform-plan` GHA workflow (`.github/workflows/terraform-plan.yml`) that, on every PR touching `terraform/**`, runs `terraform plan` for each affected env and posts the human-readable diff as a sticky PR comment.

**Deliverables.** Terraform-managed AWS infra rooted at `terraform/`, policy bundles clean, the old CloudFormation file removed.

**Verification.** Existing `enclave/aws/deploy.sh` still works against the new infra. tflint/tfsec/Checkov/OPA-Conftest clean. Diff-on-PR posts.

---

### Phase 5 — High Availability

This is the per-component HA work. The matrix is in §6; the build-out per component lives here.

**Dependencies.** Phase 4 (Terraform module foundations).

#### 5.1 TEE enclave + proxy host HA

5.1.1 RED: chaos test "kill the EC2 instance during a `signTokenOperation` call". Expected: client sees a transient failure, retries against another healthy enclave, succeeds within 30s. Currently fails because there's only one instance.

5.1.2 GREEN: build a multi-AZ enclave fleet:

- ASG across 3 AZs with `minSize=2, maxSize=N, desiredCapacity=2`. Each instance runs the three systemd units (enclave, vsock-bridge, proxy).
- Network Load Balancer in front of port 8080 (NLB rather than ALB because the HPKE-sealed body is opaque and we don't need L7 routing). Target group health check: `GET /health` every 5s, healthy after 2, unhealthy after 2.
- Each enclave has its own PCR0 measurement (same PCR0 if same EIF — they should be identical), and each enclave registers itself independently via `deploy:register-enclave`. The portal's `bindings` map ends up with N entries, all bound to the same PCR0.
- Client (`oxide-client`) is updated to obtain an attestation per request, OR to cache attestations per-enclave-key and rotate on signature failure. Either way, "the enclave I'm talking to right now" is derived from the attestation each call returns, not from an LB-sticky session. (Sticky sessions are fine as an optimization but not as a correctness assumption — see HPKE design.)

5.1.3 RED: load test: 100 RPS sustained for 5 min against the LB. Expected: latency p99 < target, no 5xx. Currently nothing is in place. GREEN: tune ASG scaling policy (target tracking on request count per target).

5.1.4 RED: rolling-upgrade test. Push a *new* EIF (same bridge context, new PCR0). Expected: instances drain one at a time, each new instance registers, traffic shifts, old PCR0 is revoked at end of grace period. GREEN: write the rolling-upgrade orchestration as an SSM Run Command document `oxide-tee-rolling-upgrade` that takes the EIF version as a parameter.

5.1.5 RED: cold-start test. New AZ outage (simulated by detaching AZ from target group). Expected: remaining AZs absorb load within scaling SLO. GREEN: ensure scaling policies are correctly cross-AZ and that the ASG re-balances.

5.1.6 Per-instance EBS is *not* shared. The only host-side state that matters across reboots is the systemd unit configs, which Terraform manages declaratively (rendered into the launch-template `user_data`). No on-disk state.

#### 5.2 L1 / L2 contract HA

5.2.1 The contracts themselves are HA by virtue of running on Ethereum / Aztec. Our HA work is *observability* and *escalation*: monitoring that detects freeze conditions, cap exhaustion, registration failures, and pages on call.

5.2.2 Concrete monitors (each is a `Phase 6` dashboard widget AND a Phase 6 alarm; the implementation work for the metric publisher lives here):

- Block lag: `ROLLUP.getProvenCheckpointNumber()` against current L1 block.
- Approved-PCR0 drift: cron job that pulls every event matching `setApprovedTeePcr0(*, true)` since deploy, compares against `pcr0-registry.json`, alerts on diff.
- Cap utilization: % of `GLOBAL_LIMIT` consumed; warn at 80%, page at 95%.
- Frozen flag: instant page.
- Registration-failure rate: % of `verifyTeeCACert` / `registerTee` reverts vs. successes over 1h window.

#### 5.3 Operator-script HA

5.3.1 The ops scripts (`yarn workspace @oxide/scripts ops:*`) are CLI tools. "HA" for them means: they retry network errors, they're idempotent w.r.t. their on-chain effects, and they can resume from a partial state.

5.3.2 RED: test that re-running `ops:withdraw-finalize` after a transient L1 RPC failure does not double-spend. The portal's `$isWithdrawalSpent` map prevents this on-chain; we should still test the client path. GREEN: client wraps idempotency on the digest level and bails early if `isWithdrawalSpent[digest]` is already true.

5.3.3 Same for `deploy:register-enclave` — already partially handled (the script catches `AlreadyRegistered` revert and continues to the L2 consume step). Solidify with tests.

#### 5.4 Multisig HA

5.4.1 A multisig is HA by signer count: 3-of-5 tolerates 2 signer outages. Document the signer rotation flow (Phase 9).

#### 5.5 Public registration UI + predicate docs HA

5.5.1 Static sites on CloudFront. HA is inherent. Smoke test (Phase 6) covers cache-purge regressions.

**Deliverables.**

- Multi-AZ enclave ASG + NLB.
- `oxide-client` updated for multi-enclave behavior.
- SSM Run Command for rolling EIF upgrades.
- Metric publishers for L1/L2 monitors.
- Idempotency tests for ops scripts.

**Verification.**

- Chaos test 5.1.1 passes against staging.
- Load test 5.1.3 holds the SLO.
- Rolling-upgrade test 5.1.4 completes end-to-end against staging.
- Monitors 5.2.2 fire on synthetic events.

**Risks.**

- The proxy and the enclave currently share a host. Multi-instance fleet means the proxy traffic itself becomes cross-AZ, which is fine, but the proxy → enclave hop is *intra-host* only — clients have to land on the *same instance* whose enclave they want their request to go to. NLB target-group sticky sessions per source-IP address would be wrong (clients NAT'd to the same IP would pin to the same enclave). Solution: the proxy on instance A only forwards to the enclave on instance A; the client picks its target enclave by re-issuing `getAttestation` per request OR by an LB-side `target_id` header that we set via consistent hashing. Need to ratify the approach as part of 5.1.2.

---

### Phase 6 — Observability dashboard

**Goal.** Single CloudWatch dashboard in the observability account, read-accessible to the right set of humans, showing every service's health.

**Dependencies.** Phase 4 (Terraform modules), Phase 5 (metric publishers).

**Tasks.**

6.1 RED: `terraform plan` JSON-snapshot test of a `terraform/modules/dashboard/` module that includes widgets for: enclave fleet health, request rate, p50/p99 latency, error rate, attestation freshness; proxy request rate + 4xx/5xx; portal `frozen` flag; cap utilization; block-lag; PCR0 registry drift; multisig pending-tx count; L1 RPC error rate; L2 sandbox-call error rate.
6.2 GREEN: implement the dashboard. Use composite alarms for "service down" rollups.
6.3 RED: synthetic event test — publish a fake "freeze" event to the relevant log group and assert the matching alarm trips and emits a PagerDuty / Slack notification.
6.4 GREEN: wire the alarms to whatever paging vendor is chosen (recommend PagerDuty for prod, Slack for dev/staging).
6.5 Access control: dashboard is in observability account. SSO permission set `OxideObservabilityViewer` for read; `OxideObservabilityAdmin` for the (small) operator group. Initially grant to everyone needed pre-onsite; document that the user wants the ability to revoke broad access post-onsite (per the goal "we can remove unnecessary people after the onsite").
6.6 RED: an access-control test that asserts a non-permitted SSO user gets a 403 when hitting the dashboard URL. GREEN: ensure IAM policy is correct.

**Deliverables.**

- `terraform/modules/dashboard/` applied into the observability account.
- Alarms + composite alarms + paging integration.
- Permission sets `OxideObservabilityViewer` and `OxideObservabilityAdmin`.
- `OPERATIONS.md#dashboard` describing widget meanings and runbook links.

**Verification.**

- Open the dashboard URL in a browser, see live data from staging.
- Trigger synthetic events for each alarm, observe paging.
- Revoke a viewer's access, confirm 403.

**Risks.**

- Cross-account CloudWatch shows metrics but not logs by default; we have to set up cross-account log subscription for any logs we want centrally viewable.

---

### Phase 7 — Public TEE registration portal

**Goal.** Anyone with a wallet on the internet can register a new TEE against a deployed portal, provided the PCR0 has been pre-approved by the multisig.

The on-chain registration flow already exists (`yarn workspace @oxide/scripts deploy:register-enclave` is the reference). This phase is about (a) making it accessible without a local TS toolchain and (b) handling the fact that registration is *staged* across many transactions.

**Dependencies.** Phase 2 (static-site CD), Phase 4 (Terraform provisions the S3 + CloudFront).

**Tasks.**

7.1 RED: playwright e2e against the planned URL `https://register.${env}.oxide.example` asserts the landing page exists. GREEN: deploy the SPA shell. Stack: Next.js static export OR Vite + React; either is fine. Wagmi/RainbowKit for wallet. Posting txs via the wallet, not via a backend.

7.2 RED: playwright e2e that completes the full TEE registration pipeline against a dev portal end-to-end: paste in an enclave HTTP URL, the UI fetches `getAttestation`, walks the 4-stage pipeline (CA chain, leaf, COSE hash, COSE sig, registerTee), and the L2 `consume_signer_registration`. GREEN: implement.

7.3 RED: surface a clear "this PCR0 is not on the allowlist yet, talk to the multisig" path when `verifyTeeCACert` / `verifyTeeClientCert` succeed but `registerTee` reverts with `UnapprovedTEE` / equivalent. GREEN: catch and message it.

7.4 RED: archival — the SPA records every successful registration into a public S3 archive under `/registrations/${env}/${tee_address}-${timestamp}.json` containing the attestation doc + the L1 tx hashes + the L2 tx hash. RED: today we archive only on the CLI flow; the UI doesn't archive. GREEN: emit the archive via a small Lambda triggered by an L1 event subscriber (the on-chain `TEEAdded` event is the trigger).

7.5 RED: an access test — assert the registration site is reachable from arbitrary IPs (no IP allowlist). GREEN by construction (no LB allowlist). Just confirm.

7.6 Document the user flow in `OPERATIONS.md#register-an-enclave` with screenshots.

**Deliverables.**

- `apps/registration-ui/` (new yarn workspace) — Next.js or Vite SPA.
- `apps/registration-archiver/` (new yarn workspace) — Lambda that archives registrations.
- Terraform modules `terraform/modules/registration-ui/` and `terraform/modules/registration-archiver/`.
- DNS: `register.dev.oxide.example`, `register.staging.oxide.example`, `register.oxide.example`.
- Documentation in `OPERATIONS.md`.

**Verification.**

- A clean browser, a fresh wallet, and a freshly built EIF can complete a registration end-to-end on dev.
- The archive bucket contains the registration record within 60s of the L1 event.

**Risks.**

- Gas. The 4-stage pipeline can run into `~16M` gas per CA cert under Osaka. The UI needs to surface gas estimates clearly so users don't get griefed by failed txs.

---

### Phase 8 — Predicate documentation portal

**Goal.** Public static site documenting per-portal: which predicate is wired, what it does, how to qualify (KYC / allowlist / whatever), what addresses it currently allows or denies.

**Dependencies.** Phase 2, Phase 4.

**Tasks.**

8.1 RED: playwright e2e that `https://predicate.${env}.oxide.example` lists every deployed portal and the address of its predicate contract. GREEN: build the static site. Data source: `infra/contracts/manifests/${env}.json` baked into the build at deploy time.

8.2 RED: per-portal page documents the predicate's `verify` semantics from on-chain reads (e.g., for the MockPredicate(true): "always returns true; no KYC; testnet only" — derived from a hand-written description committed alongside the manifest).

8.3 RED: a status check that runs `PREDICATE.verify(0x…, "0x")` against a known test address and shows the current result with a timestamp. Live data, not cached.

8.4 Document predicate-swap policy: predicates are *immutable per portal* (the portal stores `PREDICATE` as a constructor-time immutable). Swapping the predicate means a new portal. The docs site explains that explicitly.

**Deliverables.**

- `apps/predicate-docs/` (new yarn workspace).
- `terraform/modules/predicate-docs/`.
- DNS records.
- Documentation copy.

**Verification.**

- A user visits the URL and can determine, for any deployed portal, what predicate is enforced and what its current behavior is.

**Risks.**

- "What the predicate enforces" is not always extractable from on-chain reads; we have to maintain a hand-written description per predicate. Keep it short and auditable.

---

### Phase 9 — Multisig + freeze runbook

**Goal.** A real Safe deployed per env with documented signers, deliberate freeze triggers, and a rehearsed runbook.

**Dependencies.** Phase 2.5 (contract deploys, including the migration of `Ownable.owner` from the deployer EOA to the Safe), Phase 6 (so we can observe the freeze).

**Tasks.**

9.1 Determine signer set per env. Recommendation:

- `dev`: 1-of-1, dev EOA. (Threshold low so iteration isn't blocked. This is testnet only.)
- `staging`: 2-of-3, project team. (Rehearsal threshold.)
- `prod`: 3-of-5, project team + cold hardware wallets. (Real threshold. At least one signer must be on a hardware wallet stored offline.)

Get sign-off on the actual humans. Document in `OWNERS.md`.

9.2 RED: a hardhat fork test asserts the Safe-transfer-ownership tx, when executed against a prod-fork portal, results in `owner() == safe.address`. GREEN: produce the proposal calldata via `scripts/deploy/produce_ownership_transfer.ts`.

9.3 RED: a tabletop exercise — simulate a "rollup migration has happened; we should freeze" scenario and walk through the runbook. Document gaps revealed; iterate. GREEN: runbook in `OPERATIONS.md#freeze`.

9.4 RED: a hardhat fork test asserts the freeze flow:

- Signer A proposes `TEEPortal.freeze()` via Safe Transaction Service.
- Signers B, C confirm.
- Tx executes; portal `$frozen` becomes true.
- A subsequent `deposit()` reverts.
- `withdrawPendingMessage` and `withdrawFrozenNotes` continue to function.

GREEN: ensure the proposal-producer CLI works end-to-end.

9.5 Document forced-exit user flow as part of the freeze announcement. (Crosses into Phase 7's territory: the registration UI repo also hosts an "I want to withdraw from a frozen portal" wizard.)

9.6 Document signer rotation (add a signer, remove a signer, change threshold).

9.7 Communications plan: on freeze, what gets posted where (status page, Discord, X, on-chain announcement event if we want one).

**Deliverables.**

- Safe deployed per env with documented signers.
- Ownership transferred from deploy EOA to Safe per env.
- `OPERATIONS.md#freeze` runbook with rehearsed tabletop.
- `OWNERS.md` listing signers and rotation policy.
- Forced-exit wizard in the registration UI (Phase 7).
- Communications plan committed.

**Verification.**

- Tabletop exercise replayed against staging produces a `frozen == true` portal end-to-end.
- A forced-exit demo on staging succeeds.

**Risks.**

- Signer availability. A 3-of-5 with two unreachable signers becomes 3-of-3 in practice. Build redundancy into signer selection (timezones, on-call rotation).
- Operational complexity of cold storage. Document carefully; rehearse.

---

### Phase 10 — Production cutover

**Goal.** Take everything we've built on dev/staging into prod, then revoke broad access.

**Dependencies.** All phases above passing on staging.

**Tasks.**

10.1 Repeat all phases against prod, gated by manual approvals at each step.

10.2 Conduct a tabletop on the freeze runbook with the prod multisig signers.

10.3 Revoke broad observability-account access; leave only the necessary operator team and the multisig signers.

10.4 Conduct the onsite (per the goal statement: "we can remove unnecessary people after the onsite").

10.5 Sign off; declare cutover complete.

**Verification.**

- Prod is the same shape as staging.
- Access list is documented and pruned.
- Tabletop succeeded.

---

## 6. Per-component HA matrix (consolidated)

| Component                                       | Detect load                                                                                   | Handle load                                         | Crash recovery                                                                                                      | Upgrade strategy                                                                                                          |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| L1 TEEPortal                                    | CloudWatch metric on `getProvenCheckpointNumber()` lag and on revert rate from indexer        | n/a (immutable contract; load is L1's problem)      | n/a (L1 inherent)                                                                                                   | Not upgradeable. New version = new portal + freeze old (Phase 9)                                                          |
| L1 CertManager / NitroValidator                 | Same indexer                                                                                  | n/a                                                 | n/a                                                                                                                 | Replaced together with portal (immutable references)                                                                      |
| L1 EscapeDoorVerifier                           | Same indexer                                                                                  | n/a                                                 | n/a                                                                                                                 | Auto-generated from circuit vk; re-generates when circuit changes ⇒ replace portal                                        |
| L1 Predicate                                    | Indexer + status check on `verify`                                                            | n/a                                                 | n/a                                                                                                                 | Immutable per portal; swap requires new portal                                                                            |
| L2 AssertedTokenContract                        | CloudWatch + Aztec node                                                                       | n/a                                                 | n/a                                                                                                                 | Same: new contract + migration                                                                                            |
| L2 escape door circuit                          | Implicit (used at proof time)                                                                 | n/a                                                 | n/a                                                                                                                 | New circuit ⇒ new vk ⇒ new EscapeDoorVerifier ⇒ new portal                                                                |
| TEE enclave (Nitro EIF)                         | NLB target metrics + `signTokenOperation` latency CloudWatch metric (published by client lib) | ASG target tracking on RPS-per-target (Phase 5.1.3) | Multi-AZ ASG `min=2`; `Restart=on-failure` systemd already in place; instance health check unhealthy ⇒ ASG replaces | Tag-driven release (Phase 3) → SSM rolling upgrade (Phase 5.1.4) → multisig approves new PCR0 → grace period → revoke old |
| TEE proxy                                       | NLB metrics, proxy-emitted CW metrics                                                         | Same ASG (it co-resides with the enclave)           | systemd `Restart=on-failure`; ASG replacement if instance unhealthy                                                 | Bundle versioned in S3; SSM Run Command re-pulls on every host on upgrade (Phase 2.6 + 5.1.4)                             |
| Operator scripts (CI-invoked dev only)          | GHA job duration metric                                                                       | n/a (queued by GHA concurrency)                     | GHA retries transient steps; scripts are idempotent (Phase 5.3)                                                     | Published per Phase 2; pinned by version in CI manifest                                                                   |
| Operator scripts (human-invoked)                | n/a                                                                                           | n/a                                                 | n/a                                                                                                                 | Docker image versioned (Phase 2.5); operators pull explicit tags                                                          |
| Registration UI / predicate docs (static sites) | CloudFront request metrics                                                                    | CloudFront auto-scales                              | Multi-region S3 origin if needed; CloudFront edge-cache continues serving on origin outage                          | Atomic S3 sync + invalidation (Phase 7, 8)                                                                                |
| Multisig (Safe)                                 | Safe Transaction Service polling for pending txs                                              | n/a (gated by signer count)                         | Signer redundancy = 3-of-5 (Phase 9.1)                                                                              | Threshold/signer changes are themselves Safe txs (Phase 9.6)                                                              |
| Dashboard                                       | Cross-account CW                                                                              | n/a                                                 | CW inherent                                                                                                         | `terraform apply` of the dashboard module (Phase 6)                                                                       |

---

## 7. Concurrency, queueing, cancellation matrix

| Pipeline                              | Concurrency group                | Cancel in progress? | Rationale                                        |
| ------------------------------------- | -------------------------------- | ------------------- | ------------------------------------------------ |
| PR validation (any `ci-*.yml`)        | `pr-${{ github.ref }}`           | YES                 | Newer commit obsoletes older                     |
| Infra deploy (`cd-infra-${env}`)      | `deploy-${env}-infra`            | NO                  | Half-applied CFN change-set is worse than queued |
| Lib publish                           | `deploy-${env}-libs-${pkg}`      | NO                  | npm publish race conditions                      |
| Scripts image                         | `deploy-${env}-scripts`          | NO                  | ECR push race / tag overwrite                    |
| Proxy bundle                          | `deploy-${env}-proxy`            | NO                  | S3 PUT race                                      |
| Contract deploy (dev)                 | `deploy-dev-contracts`           | NO                  | On-chain side effects                            |
| Contract deploy (staging/prod)        | `deploy-${env}-contracts`        | NO                  | Plus manual approval gate                        |
| TEE release (`release-tee.yml`)       | `release-tee`                    | NO                  | Sequential release tags                          |
| TEE rolling upgrade (SSM Run Command) | n/a (SSM serializes)             | n/a                 | SSM enforces                                     |
| Multisig proposal producer            | `propose-${env}-${proposalKind}` | NO                  | Avoid duplicate proposals                        |

---

## 8. File-layout deltas (what we add to the repo)

```
.github/
  workflows/
    ci-format.yml
    ci-lint.yml
    ci-jest.yml
    ci-forge.yml
    ci-e2e.yml
    ci-noir.yml
    ci-design-sync.yml
    ci-required.yml         # umbrella
    cd-infra-dev.yml          # on: push to main, paths: infra/**
    cd-infra-staging.yml      # on: push, tags: infra-v*-rc*
    cd-infra-prod.yml         # on: push, tags: infra-v* (excl. -rc*), env: prod
    cd-libs-dev.yml           # on: push to main, paths: yarn-project/oxide-client/**, yarn-project/tee-attestation/**
    cd-libs-staging.yml       # on: push, tags: client-v*-rc*, attestation-v*-rc*
    cd-libs-prod.yml          # on: push, tags: client-v*, attestation-v* (excl. -rc*), env: prod
    cd-scripts-dev.yml        # on: push to main, paths: yarn-project/scripts/**
    cd-scripts-staging.yml    # on: push, tags: scripts-v*-rc*
    cd-scripts-prod.yml       # on: push, tags: scripts-v* (excl. -rc*), env: prod
    cd-proxy-dev.yml          # on: push to main, paths: yarn-project/tee-proxy/**
    cd-proxy-staging.yml      # on: push, tags: proxy-v*-rc*
    cd-proxy-prod.yml         # on: push, tags: proxy-v* (excl. -rc*), env: prod
    cd-contracts-dev.yml      # on: push to main, paths: l1-contracts/**, noir-projects/**
    cd-contracts-staging.yml  # on: push, tags: contracts-v*-rc* — produces staging Safe bundle
    cd-contracts-prod-propose.yml  # on: push, tags: contracts-v* (excl. -rc*), env: prod — produces mainnet Safe bundle
    cd-ui-dev.yml             # on: push to main, paths: apps/registration-ui/**, apps/predicate-docs/**
    cd-ui-staging.yml         # on: push, tags: ui-v*-rc*
    cd-ui-prod.yml            # on: push, tags: ui-v* (excl. -rc*), env: prod
    cd-tee-dev.yml            # on: push to main, paths: §1.5 design-relevant set
    release-tee.yml           # on: push, tags: tee-v*  (-rc* → staging, bare → prod after multisig)
    _meta/
      lint-workflows.yml
      gitleaks.yml
      terraform-plan.yml      # PR comment with `terraform plan` diff per affected env
terraform/                  # IaC root; `terraform/package.json` is @oxide/infra (private; Changesets discovery only)
  package.json
  README.md
  bootstrap/                 # State backend (S3 + DynamoDB + KMS) + account baseline inside oxide-dev; first-time local-state apply. Does NOT manage Org/Identity Center (aztec-labs-owned).
  envs/
    dev/main.tf              # composes the oxide-* modules for the oxide-dev sub-account
    staging/main.tf          # added in Phase 2 when staging account is enrolled
    prod/main.tf             # added in Phase 10 when prod account is enrolled
  modules/
    env-registry/            # emits per-env JSON consumed by yarn-project/scripts
    oxide-account/           # reusable Organizations sub-account baseline (encryption defaults, CloudTrail, observability role)
    github-oidc/             # GitHub OIDC provider + per-service IAM role; account-id parameterized
    secrets/                 # AWS Secrets Manager wrapper with rotation defaults
    oxide-ecr/               # ECR repos + lifecycle policies
    nitro-host/              # replaces enclave/aws/stack.yaml
    enclave-fleet/           # multi-AZ ASG + NLB
    nitro-runner-asg/        # self-hosted GHA runner ASG for reproducible EIF builds
    registration-ui/         # S3 + CloudFront for register.<env>.oxide.example
    registration-archiver/   # Lambda + S3 archive
    predicate-docs/          # S3 + CloudFront for predicate.<env>.oxide.example
    pcr0-registry/           # public S3 bucket + CloudFront for pcr0-registry.json
    dashboard/               # CloudWatch dashboard + alarms + paging integration
    cross-account-observability/
    secure-bucket/           # extracted in Phase 4 IMPROVE
    secure-role/             # extracted in Phase 4 IMPROVE
  policies/                  # OPA/Conftest bundles
    iam.rego
    s3.rego
    ...
  test/
    snapshots/               # `terraform show -json` golden files per env
    plan/                    # vitest tests that parse plan JSON and assert resource shape
    chaos/
      kill-enclave.test.ts
      ...
infra/                      # non-IaC configuration root (manifests, schemas; CDK no longer lives here)
  contracts/
    manifests/
      dev.json
      staging.json
      prod.json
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
      deploy/
        produce_prod_deploy_bundle.ts
        produce_ownership_transfer.ts
      ops/
        verify_pcr0_registry.ts
      post_deploy/
        smoke.ts
OPERATIONS.md               # new
OWNERS.md                   # new
devops.local.plan           # this file
```

`bootstrap.sh` is extended to fan out to `infra/` and `apps/*`. The existing format/lint/test targets pick up the new workspaces automatically because they already iterate `@oxide/*`.

---

## 9. Sequencing summary

```
Phase 0  ── Phase 1  ── Phase 2  ── Phase 3  ── Phase 4  ── Phase 5  ── Phase 6
                                       │
                                       └── Phase 7 ── (Phase 9 forced-exit wizard)
                                       │
                                       └── Phase 8
                                       │
                                       └── Phase 9 ── Phase 10
```

Phases 7, 8, 9 (preparation) can run in parallel with Phase 5 and 6 once Phase 4 lands.

Realistic calendar (single engineer, no other interruptions; multiply by 1.5× for normal interrupts):

- Phase 0: 3 days
- Phase 1: 4 days
- Phase 2: 6 days (Phase 2.5 adds 3)
- Phase 3: 8 days (reproducibility is where the time goes)
- Phase 4: 4 days
- Phase 5: 8 days
- Phase 6: 3 days
- Phase 7: 6 days
- Phase 8: 3 days
- Phase 9: 4 days
- Phase 10: 3 days

Total ~52 person-days. Parallelizable to ~6 weeks with two engineers.

---

## 10. Risks and open questions (consolidated)

### Open questions (need owner answers before we start)

- ~~Q1. Account topology: do we already have AWS Organizations + SSO set up, or do we need to create them from scratch?~~ **Answered:** aztec-labs runs Org `o-52h87hybly` (mgmt account `278380418400`, `joe@aztec-labs.com`), FeatureSet ALL, SCPs enabled, federated to Google Workspace via SAML through AWS IAM Identity Center. The existing `Aztec Enclave` sub-account `694559095512` is adopted as `oxide-dev` (was already single-purpose oxide — only the `oxide-tee-test` CFN rig + org-managed SSM glue). Region: `us-east-1`. Operator access via SSO `AdministratorAccess` permission set (mitchell@aztec-labs.com confirmed). `oxide-staging` and `oxide-prod` requested from Joe when Phase 2 / Phase 10 need them.
- Q2. Domain: what root domain do we use? (Plan assumes `oxide.example`.)
- Q3. Paging vendor: PagerDuty, Opsgenie, Slack-only?
- Q4. Predicate strategy on testnet: stay with `MockPredicate(true)` or front a real Predicate fork?
- Q5. Multisig signer set: who are the humans, and how many hardware wallets do we have?
- Q6. Prod L2 chain: is "Aztec mainnet" available on our target timeline, or do we ship on Aztec testnet first?
- Q7. Is there a budget cap on AWS spend? (Multi-AZ enclave fleet across 3 envs is ~$1500-3000/mo just for the c5.xlarge instances.)

### Risks (we plan around them)

- R1. EIF non-reproducibility. Mitigation: Phase 3.2 is built around this; treat as a first-class TDD problem.
- R2. Hugepage fragmentation forcing reboots blocks rolling upgrade SLOs. Mitigation: SSM rolling upgrade in Phase 5.1.4 explicitly accommodates reboot windows; per-instance drain time is ~3-5 min.
- R3. Aztec L2 testnet/mainnet timelines may not match our schedule. Mitigation: dev/staging on Aztec testnet, prod cutover gated on mainnet readiness.
- R4. `oxide-client` multi-enclave UX is non-trivial when clients want consistent enclave-stickiness for in-flight operations across multiple submissions. Mitigation: ratify approach in Phase 5.1.2 before implementing; consider per-operation enclave-pinning via a small header.
- R5. Public registration UI gas costs could surprise users. Mitigation: explicit estimates surfaced in the UI (Phase 7.6); document approximate USD costs at common L1 gas prices.
- R6. Multisig signer fatigue: large signer sets become slow to coordinate. Mitigation: timezone-distributed signers, async signing tooling, clear SLAs in the runbook.
- R7. We have no current code coverage measurement, so the 80% gate may surface tech-debt-shaped issues in Phase 1. Mitigation: start with a lower gate (60%) for legacy code and ratchet up; new code is 80% from day one.

---

## 11. What this plan does NOT cover (explicitly out of scope)

- Smart contract auditing process and remediation cycles. (Belongs in a separate security plan.)
- Bug bounty / responsible disclosure program. (Separate.)
- User-facing wallet integrations beyond the registration UI and predicate docs. (The client SDK is enough; downstream wallet integrations are partner work.)
- Legal / compliance work around bridge operation (KYC structure of Predicate, geo-restrictions, etc.). The Predicate slot is an architecturally-clean place to plug those in, but the *content* of those policies is a product/legal decision.
- Performance optimization of the on-chain Jacobian ECDSA / SHA-384 staging beyond what already exists.
- Aztec-rollup-side operational concerns (we depend on a healthy rollup; we don't run it).

---

End of plan. Owner: please ratify §3 (D1–D12) and answer the remaining §10 open questions (Q1 answered above); once those are settled the Phase 0 tasks can be turned into a task list and started.
