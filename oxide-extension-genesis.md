---
type: reference
title: "oxide — extension genesis: from the terraform-control poc to the ledger arm"
status: START HERE for `rq/oxide-deploy-overhaul`. This freezes `rq/terraform-control-poc` as finished and opens the extension that rebuilds the deploy. The poc's ten working documents are archived at `Work/projects/oxide-deploy-overhaul/archive/` and are no longer maintained.
tags: [oxide, deploy, ledger, overhaul, genesis, handover]
created: 2026-08-17
branch: rq/oxide-deploy-overhaul
account: "936303389581"
related: [oxide-deploy-overhaul-proposal]
---

# Extension genesis

The terraform-control poc is done. It set out to prove that the oxide estate could be brought up from an empty AWS account and torn back down, and it did that. Everything it produced is a record now, not a plan.

This document does two things. Part 1 freezes the poc — what it built, what it proved, what it left behind and what was decided along the way — so that the ten working documents it generated can be archived instead of maintained. Part 2 states what the extension is for.

The one document that stays live beside this one is [`oxide-deploy-overhaul-proposal.md`](./oxide-deploy-overhaul-proposal.md). It is the design the extension implements, so it is not archived.

---

## Part 1 — The poc, frozen

### What it was

`rq/terraform-control-poc` started as a cleanup of the Terraform control surface and became the first end-to-end bring-up the estate has ever had. Three sittings:

| | |
| --- | --- |
| **2026-08-15** | the chaff sweep (8 planned commits), then the first live bring-up — phases 0-4, 8 reactive commits, every one a bug the run found |
| **2026-08-16** | the version deploy — `v1` deployed, smoke-passed and published; 2 more reactive commits |
| **2026-08-16 → 17** | the teardown — the first inverse pass ever executed, 6 more findings |

### What it produced

| | |
| --- | --- |
| Branch | `rq/terraform-control-poc`, 70 commits, unpushed, no PR |
| Size | 323 files, +12,793 / −7,294 against `origin/main` |
| Structural change | `infra/` split into `oxide/` + `resolver/` + `relayer/`, one deployable each; `app` retired as a term; bootstrap waves became data (`infra/<tree>/bootstrap/waves.json`); the `oxide` dispatcher replaced the per-command shims |
| Live proof | dev `v1` deployed to account 936303389581, smoke test passed a deposit → store → transfer round-trip, manifest published, then torn down |
| Findings | 30, of which 13 fixed; 16 tagged `[main]` because the defect outlives this branch |

### What it proved, and what it did not

Proved: the three bootstrap trees fan out in parallel with no contention; 15 Terraform roots converge and re-plan clean; the KMS signing path works for `forge --aws` and `cast --aws`; a version can be deployed, proven and published; a teardown can be executed at all.

Not proved: cutover has never run, on any env. Eleven of the seventeen open findings closed only because a human intervened by hand — a Cloud Map deregistration, five tfvars synthesized for a destroy, an SSM parameter restored to break a deadlock, a cross-env address typed in. That list is the honest measure of the distance to unattended CI.

### What survives in 936303389581

Recorded at teardown on 2026-08-17 and **not re-verified since — the credentials in this shell are expired.** Treat every line as a claim to check before the next bring-up, not as current fact.

- **Four KMS signing keys**, kept on purpose. `30-keys` is absent from every destroy wave, so a rebuild reuses the same keys and therefore the same Ethereum addresses. They can be funded before anything runs.
- **~33 SSM parameters** under `/oxide/dev/`. `deployment-start-checkpoint` is among them, is a derived output, is stale, and must be cleared before a rebuild reads it.
- **The v1 contracts on Sepolia**, immutable and unreferenced. The portal's `owner()` is the zero address because `fleet-launch` renounced. A rebuild deploys new addresses.
- **Nothing in Secrets Manager.** Thirteen secrets were hard-deleted with no recovery window. All must be re-seeded through `secrets.sh`, including the third-party ones (Pimlico, Etherscan, the L1 RPC provider, the prover endpoint).
- ~~An orphaned `oxide-resolver-gateway-dev` Lambda~~ — **checked live 2026-08-17: gone.** `GetFunction` returns `ResourceNotFoundException`. The by-hand destroy did remove it.

`ephemeral = true` must be set **before** the keys are applied. It lets `destroy` run at all, and it sets the KMS deletion window to the 7-day minimum instead of 30.

### Decisions that are settled

These do not get relitigated. The reasoning is in the archived chaff-sweep brief and session handover; only the conclusions are carried forward.

1. Keep the `base.tf` "Declared, not used" padding — it is legible and inert.
2. Keep `env_profile`'s four axes — each names a reason that comes apart on a fourth env.
3. Two Terraform runners, not one: `util/terraform.sh` (deploy-time, unattended) and `util/terraform-stack.sh` (bootstrap, human-gated).
4. `ephemeral` stays as the destroy guard, and no permanent env sets it.
5. `deploy/oxide` execs the compiled CLIs directly; `deploy.yml` runs the same string a laptop types.
6. The `envs.json` drift check is a jest test, not a workflow step. CI logic does not live in YAML.
7. dev is account 936303389581 in `us-east-1`, not the `audit-ci` profile's `eu-west-2` default.
8. `key_step_up_mechanism = "none"` for dev, because the operator is the human.
9. ENS is skipped on dev, and prod does no ENS at all.
10. Etherscan verification is not chased on a disposable env; `cast code` comparison is the check.
11. The CI wave-matrix duplication in `infra-bootstrap.yml` is left alone until a setup job can emit the matrix from `waves.json` via `.github/scripts/`.

### Learnings that cost time

- A profile's region is not the env's region. Anything typed by hand inherits `eu-west-2` and fails `ParameterNotFound`, which reads exactly like "the key was never created".
- Never pipe an `oxide` command that can prompt. Use `script -q <file> ./oxide …`.
- A local `yarn test` pass says nothing about whether an image builds or whether a shell step runs anywhere but this laptop. Both of day two's blocking bugs were in shell no test covers.
- An empty Terraform block can be silently dropped. Measure what AWS stored; do not trust that config equals state.
- `terraform destroy` cannot remove a signing key, and a destroy plan must not read something that may already be gone.
- A long destroy outlives the session it started with. A NAT gateway takes 20-40 minutes; the assumed-role session does not.
- Re-running clean beats hand-recovering partial state on a fresh env. The abandoned `portal-contracts` pass cost 0.0234 ETH.

### Things worth not re-deriving

- The state bucket `oxide-infra-tfstate-936303389581` predates all of this and holds nine empty sandbox states under `oxide-infra/sandbox/`. Our prefix is `oxide-infra/dev/`. **List before deleting.**
- No DNS leaks anywhere. Every CloudFront is on its default `*.cloudfront.net`; the only Route53 object was a private zone association.
- You are not locked out of any KMS key. Verified against live policies, not module source.
- `./bootstrap.sh format --check` is red and was red before any of this — nine Solidity files, byte-identical failures before and after.
- The `@oxide/scripts` lint tripwire is 39 `camelcase` errors, not 40.
- The two `30-keys` roots validate locally with no git config at all: their module sources are `git::https://`, resolved through the `gh` credential helper.
- `enclave/test/reproduce.sh` exists and has never been run. It is the natural check that the `linux/amd64` pin gives a machine-independent PCR0.

---

## Part 2 — The extension

### The branch relationship

**Rebased onto `origin/main` twice.** The first, onto `53a6b384`, was conflict-free. The second, onto `738f24eb`, was not: main had added fleet HTTPS and scoped DNS, written against `infra/bootstrap/main.tf` — a file this branch's first commit deletes in favour of `infra/oxide/bootstrap/stacks/*`.

Replaying 92 commits over that meant resolving the same structural conflict against layouts that no longer exist, so the poc's 70 commits were squashed into one first. They stand unsquashed on `rq/terraform-control-poc`, which is the record of what ran, so nothing was lost — and the squash meant main's feature met the *final* `infra/` layout rather than an intermediate one. Eleven conflicts, resolved once.

**Main's fleet-HTTPS work was dropped on purpose, to be re-done in Terraform** (`105674ba`), which is where it belongs: this branch moved the fleet into a Terraform root, and main drives ALB listeners, certificates and Route 53 records from TypeScript. Taking our side left half of it merged — git found no textual conflict in the data plumbing — so the halves were removed too. The commit message lists every piece, and `67d7e2a7` is the Terraform re-implementation: three shared handles the bootstrap always publishes (empty where an env has no DNS root), a 443 listener and a per-version `aws_route53_record` in the same root as the load balancer they point at, and a deploy-role grant scoped to the one declared zone. 144 lines against main's ~220, and no TypeScript. Kept from main: aztec 5.2.0 stable, the prod WAF geoblock list, ERC1271.

```
origin/main  738f24eb
     │
     ├── 462e6ac2  the terraform-control poc, squashed  (70 commits)
     ├── … 22 commits from this session …
     └── 105674ba  drop main's fleet-HTTPS wiring        (tip)
```

**Every SHA was rewritten again.** Pre-rebase state is kept at `backup/pre-rebase-2`. `rq/terraform-control-poc` remains unrebased as the frozen record where the findings' SHAs resolve.

**This branch supersedes the poc branch; work continues here.**

### The aim

The poc proved the estate comes up. It also proved *how* it comes up is wrong, and it produced the evidence for the argument in [`oxide-deploy-overhaul-proposal.md`](./oxide-deploy-overhaul-proposal.md): contract deployment is irreversible and everything else is convergent, and today the estate has that backwards in both directions.

This branch rebuilds the deploy on that thesis. In order of what the poc's findings actually cost:

1. **A task ledger for the irreversible half.** One SSM record per task, claim written first with `Overwrite=false` as the lock, gate written last, inputs hashed, outputs carried in the record. This deletes every bespoke `has*` predicate and turns "partial state that looks done" into "partial state that re-runs". Fixes findings 18 and 20.
2. **Durable task outputs.** Forge's per-contract broadcast record moves into the ledger, so recovery reads addresses, transaction hashes and the commit from state instead of hoping a gitignored file survived the working directory.
3. **Preconditions evaluated up front.** Every funding, credential and chain check reported together by `plan`, rather than discovered serially over hours.
4. **Reconcile for the units that converge.** The relayer is a single `apply`; `resolver apply` splits from `resolver cutover` so that the one user-visible state change in the estate is one verb with a plan and a rollback.
5. **The orchestrator.** Ordering across units becomes a declared graph, not a step number buried inside a unit that claims it has no such dependency.

### Out of scope

- **CREATE2 / deterministic addresses.** Proposal §9 argues that salted deploys would dissolve much of §§3-4 rather than implement them. It is a long-term goal, it changes `l1-contracts/script/**`, and it is explicitly deferred. Nothing on this branch depends on the answer.
- **Prod.** Prod runs `requiresRelayer: false`, `doesEns: false` and a seeded L1 token, so it has a different shape and does not exercise the paths being rebuilt. dev is the env that has to come up and down repeatedly, so dev is what justifies the work.
- **The A2 signing hop.** The cutover has never completed because the hand-run session is on neither of the key's two admitted paths. See below; it is tracked as its own piece of work.

### The A2 key, and why the cutover has never completed

**What the key is.** `resolver-record-owner` owns the environment's single resolver record in the `AccountRegistry`. It signs the record's creation (`resolver-record`) and the three repoints a cutover makes — deposit pool, L2 publishing address, CCIP URL. The manifest states its blast radius plainly: *redirects all future deposits for the name*. It is a deploy-time identity only: `resolver_signup.ts`, `resolver_cutover.ts` and `ops/register_name.ts` are its only callers, and no runtime service reads it. The resolver service's own keys are `resolver-circuit` (kms-wrapped derivation material) and `l2-resolver-account` (grumpkin, for SIPA notes).

**Why A2 and not A1.** A1–A5 sort by what a key *does*, not by how dangerous it is: A1 is contract deploy, A2 is ops/governance transaction, A3 a service signature, A4 a transaction sender, A5 CI automation. This key deploys nothing — it sends transactions against an already-deployed registry that change where money routes — so it is A2 by definition, and the `deployer` key beside it in the same manifest is A1 because it deploys. A2 carries the *stricter* bar, not the weaker one: `kms-signing-key` has a precondition refusing an A2 key without `human_signers` and a step-up mechanism, on the grounds that *"ownership levers and pricing changes are the keys where a stolen session must not be enough"*. The upstream repo also records why the taxonomy is shaped this way — A2 and A5 were once split by execution mechanism, so a governance action run from CI classified as A5 and inherited none of A2's bar.

**Why the cutover fails today, precisely.** The key policy admits two principals:

| Path | Principal | Reachable from |
| --- | --- | --- |
| human | `role/kms-human-signer/oxide-dev-resolver-signer-ops` | the operator's Identity Center session, via `AssumeRole` — verified live |
| workload | `role/oxide-resolver-deploy` | GitHub Actions OIDC only (`repo:aztec-labs-eng/oxide:environment:dev`) |

The hand-run uses the Identity Center session **directly**, which is on neither path, and `kms:Sign` is denied. The workload grant has been in the manifest since the key was first declared (`5ea1bb41`), with a comment saying it exists so *"the resolver cutover stays unattended, which is what makes this env rebuildable on a loop"*.

**So there are two routes, and only one of them is code.**

1. **In CI, nothing needs changing.** `oxide-resolver-deploy` is already admitted to sign. Running the cutover from GitHub Actions in the `dev` environment reaches the key as designed.
2. **On a laptop, the code needs one hop.** `signingAccount` (`deploy-lib/src/deployer_account.ts:41`) calls `createKmsAccount({keyId, region, expectedAddress})`, which builds its own `KMSClient` from the ambient chain. To use the human path it must assume the signer role and pass a client built on those credentials — `KmsSignerConfig` already accepts `client?: KMSClient`, so no change to `@aztec-labs-eng/kms-signer`. It cannot be done by exporting the signer role's credentials for the whole run: that role is deliberately narrow and is denied `ssm:GetParameter` on the registry path the same step reads first. Two identities at once — the operator's session for state, the signer role for the signature alone.

**Built 2026-08-17 in `e032defe`.** `signingAccount` assumes the key's signer role and passes a `KMSClient` built on those credentials; the credentials never leave that client. `key-registry` publishes `<prefix>/<id>/signer-role-arn` beside the arn/address handles, only for keys the manifest routes through `assumed-role` — so its presence is the signal, and a key without one is reached by the ambient session exactly as before. `@aws-sdk/client-kms` and `client-sts` become direct deps of `deploy-lib`; both were already resolved.

**Verified live against account 936303389581 on 2026-08-17**, read-only — nothing was signed and no Terraform was applied.

| Check | Result |
| --- | --- |
| the signer role exists | `arn:aws:iam::936303389581:role/kms-human-signer/oxide-dev-resolver-signer-ops`, path `/kms-human-signer/` |
| the operator's session can assume it | yes — `sts:AssumeRole` returned a session |
| who may `kms:Sign` the key | one statement only: `AllowSignByHumans`, naming that role. `KeyAdministration` (the SSO admin role) holds sixteen actions and `Sign` is not among them |
| the workload path | a KMS **grant**, not a policy statement: `…-workload-…-oxide-resolver-deploy`, operations `Sign, DescribeKey, GetPublicKey`. Grants take no IAM conditions, which is why the step-up condition lives in the key policy |
| our code through the role | derives `0x2E58…B28c`, matching the address `30-keys` published |

**The failure mode is worse than "denied".** `createKmsAccount` only calls `GetPublicKey`, which the ambient session *can* do — through the account-root read delegation, not through `KeyAdministration`. So under the operator's session the account constructs fine and derives the right address; the denial arrives at the first `updateResolver…` call, several writes into the cutover. A step that looks correctly wired fails at the transaction.

**`kms:Sign` was then exercised end to end**, with permission, over `keccak256("oxide-a2-liveness-check")` — a digest with no feasible transaction preimage. Through the ambient session it is denied, naming the SSO role. Through the signer role it signs, and the signature recovers to `0x2E58…B28c`. That covers the whole chain: `AssumeRole` → `KMSClient` → `kms:Sign` → the recovery-id matching inside `kms-signer` → the published address.

**Still to do for the fix to be automatic:** `/oxide/dev/resolver/keys/resolver-record-owner/` holds only `arn` and `address`. The `signer-role-arn` parameter needs a `30-keys` apply before `signingAccount` finds it; until then the ambient path runs, exactly as before. The Terraform that publishes it is committed in `e032defe`.

The sizing that preceded the fix:

| | | |
| --- | --- | --- |
| **The fix** | `deployer_account.ts`: read a signer-role ARN, `AssumeRole`, build a `KMSClient` on those credentials, pass it as `client`. `@aws-sdk/client-kms` and `client-sts` are already in `node_modules` (both used elsewhere); they become direct deps of `deploy-lib` | **~20** |
| discoverability | publish `<prefix>/<id>/signer-role-arn` from `key-registry` (the ARN is already in `local.key_human_signers[id].role_arns`) and a getter on each state class, so nobody types an ARN | ~20 |
| tests | a getter round-trip. The assume-role hop itself is not unit-testable and stays unproven until a live run | ~10 |

The hop belongs in `signingAccount`, not in the cutover command. The signer role is denied `ssm:GetParameter` on the registry path the same step reads first, so the credentials must scope to the KMS client alone rather than to the run. Putting it there also fixes `resolver_signup.ts` and `ops/register_name.ts`, which sign with the same key; a flag on `cutover` would fix one of the three.

**The two-person rule.** A declared field on every A2 or governance-blast-radius key, answering who the second pair of eyes is. `kms-signing-key` refuses to create such a key without one, on the grounds that *"the requirement is real whether or not it is written down; this makes it written down."* Three values: `safe` — the privilege sits behind a multisig and this key is one signer among several, the recommended end state for anything that moves money; `github-environment` — the operation runs in a workflow whose environment has required reviewers, cheap and auditable but it approves a *job* rather than a *transaction*, since the released role session can sign more than the reviewer read; and `accepted-risk:<reason>` — no second party, with at least ten characters of reason so it is a decision on the record rather than an omission. Dev's `resolver-record-owner` declares the third, naming the workload grant that coexists with the human signers as the reason the gate is not enforced.

**What this costs on dev, and what prod must not copy.** With both paths present the human gate is a rehearsal path rather than a control — anything that can reach `oxide-resolver-deploy` can sign, so the two-person rule is not enforced. The manifest says so in as many words and records it as an accepted testnet risk: the name is a testnet name and the deposits are testnet deposits. There is no prod resolver manifest yet; prod is expected to provision no key at all until the resolver custody question is answered, at which point the real decision arrives — whether a go-live may ever be unattended, or whether A2 means the record moves only under a human.

### What already exists here

Three commits. The first two are the ledger, six files, +503 / −65:

| | |
| --- | --- |
| `deploy-lib/src/ledger.ts` | the ledger primitive — `pending`, claim, `complete`, `clear`; records at `/oxide/<env>/versions/<v>/ledger/<task>` |
| `deploy-lib/src/ledger.test.ts` | its tests |
| `deploy-lib/src/state.ts` | `putVersionParamIfAbsent` and friends, which the claim uses as its lock |
| `scripts/src/deploy/steps/portal_contracts.ts` | `portal-contracts` split into the `deploy-portal` and `deploy-withdrawal-subsidy-manager` tasks |
| `scripts/src/deploy/teardown.ts` | clears the ledger, so a task not named in `LEDGER_TASKS` cannot survive a teardown and block the next deploy |

The third, `93dbc616`, is the FPC funding split described below: `steps/fund_fpc.ts` and `env_cli.ts` are new, `steps/fund_subsidies.ts` loses its tail, and `deploy/oxide` gains an `env` group. `08eb4019` returns `fund-fpc`'s default wait to the original ten minutes.

The fifth, `63c98152`, is preflight. `deploy-lib/src/preconditions.ts` declares a `Precondition` and an evaluator that never throws; six protocol steps export a `preconditions()` alongside their `run()`; `version_cli.ts` evaluates every selected step's set concurrently and reports them together before the first step runs. A condition an earlier selected step produces is skipped rather than failed, so a fresh full run does not fail on a portal `portal-contracts` has not deployed yet — but `--only fleet-launch` does check it. `--plan` reports and carries on; a real deploy stops. Every inline throw stays, because a balance that passed preflight can be spent before its step runs.

The sixth, `78742e67`, renames `oxide relayer stage` to `apply` and gives it preflight. The unit was never a pipeline — one function converging a Terraform root, an image tag and a systemd unit, with no ordering and nothing resumable — so the rename is the whole structural change, and the substance is that the signer's balance is now checked before Terraform converges instead of warned about after. Preconditions gained an `advisory` severity for it: an unfunded relayer starts and idles, so that one reports and never blocks, while a missing signer does. `seed` is unchanged — folding it in waits on the signer moving to the key registry, which changes how `oxide-relayer` signs rather than how the deploy stages it. `preflight()` moved to `scripts/src/deploy/preflight.ts` so both CLIs report identically.

The seventh, `d9329ab6`, is the cutover. §3.4's split already existed — `cutover` builds nothing and applies no Terraform, and `bringup` is the only thing that does — so the work was that its five checks ran in code order, three of them only *after* step 1 had provisioned an L2 account. All five are now preconditions evaluated up front, and the banner reports `<live> -> <target>` with the rollback command naming the version being left. **The cutover still cannot complete on any environment**, for the reason below.

The eighth, `b3bc09ec`, renames `oxide resolver services` to `oxide resolver apply`. The unit had two names for one thing — the dispatcher said `services`, the CLI said `bringup` — and neither described what it does, which is converge Terraform, push images and stage units. It also nested `services` inside `resolver services`, which §2.7 lists as the confusion you notice first. The step and the Terraform root keep their names; those are the thing rather than the act. Step selection stays, because `--from services` is the only way to bring the resolver up while `resolver-record` needs a key the deploy cannot sign with.

Verified 2026-08-17: `deploy-lib` jest is 6 suites / 87 tests green, `scripts` jest is 6 suites / 75 tests green, `scripts` typechecks and prettier-checks clean, and eslint holds at the pre-existing 39 `camelcase` errors. The dispatcher's help, unknown-verb and three guard paths were executed. **No commit on this branch has ever executed against AWS.** They were written after the run that motivated them, so the claim path — `putVersionParamIfAbsent` as a lock — is asserted, not demonstrated. A live run is the only thing that proves it.

### The open piece nothing else fixes

Everything in findings 18, 20 and §§2.1-2.4 of the proposal is one defect wearing several hats, and the ledger closes all of it. **Finding 22 is the exception**, and it is the reason the orchestrator exists at all.

`fund-subsidies` mints to the two subsidy managers, tops the FPCFunder up, then blocks for ten minutes waiting for a relayer to swap the balance into fee juice. Three problems stack:

- The protocol unit's header states it needs nothing from the relayer. Step 5 of 8 blocks on the relayer. The claim is true on prod, where the step is filtered out entirely, and false on dev and staging, which are the envs that exercise it.
- The swap cannot succeed on a fresh env at all. `FPCFunderTestnet` routes through a hardcoded Uniswap v4 pool key, the pool is per-environment because each env has its own token, and **nothing in the repo creates it**. Simulating the swap reverted with `PoolNotInitialized()`.
- The 10-minute timeout contradicts the economics. The caller bounty ramps over 24 hours from the funder's construction.

The valuable half of the step — minting, which is pure, idempotent and relayer-free — completed. Only the swap-and-claim tail is unreachable, and `smoke` does not depend on it.

**Split in `93dbc616`.** `fund-subsidies` now mints to the two subsidy managers and nothing else, so the protocol unit's "needs nothing from unit 3" header is true. The FPCFunder top-up, the swap wait and the L2 claim are `oxide env fund-fpc` — a new dispatcher group for operations that join two deployables, and the first node of the orchestrator described in §4. The node simulates the swap before it waits: `PoolNotInitialized()` fails immediately and says why, any other revert reports the bounty position and proceeds. The fixed ten-minute poll became `--wait-minutes`, still defaulting to 10 but now a decision the caller can make against a bounty ramp that runs over 24 hours, and `OXIDE_SKIP_FPC_CLAIM` became `--no-claim`.

Two things this did not fix. **Nothing still creates the Uniswap v4 pool** — the node now fails fast and explains instead of burning ten minutes, but a fresh env still cannot complete the swap until the pool exists, so that is either a step or a documented manual prerequisite and it is not written yet. And the proposal's §4.1 graph names the node `env:fund-subsidies`, which is now wrong: the subsidy minting stayed in the protocol, and the node that moved is `env:fund-fpc`.

### Order of work

1. Rebase onto `origin/main` — one commit, no overlap with the deploy tree.
2. Durable task outputs into the ledger, finishing what `d9d92cac` started.
3. ~~Preconditions in `plan`, reported together~~ — done in `63c98152`.
4. ~~Split `fund_subsidies.ts` at the relayer edge~~ — done in `93dbc616`. Deciding where pool creation lives is still open.
5. ~~Collapse the relayer to `apply`~~ — done in `78742e67`. ~~The resolver cutover~~ — done in `d9329ab6`; it was already split from `bringup`, so the work was preflight. ~~Renaming `resolver services` to `apply`~~ — done in `b3bc09ec`.
6. ~~Build becomes a prerequisite with a digest~~ — done in `0efc0eb2`. Publishing artifacts *under* the digest is not; the shell seam is unchanged.
7. ~~The orchestrator~~ — `plan` in `400b57d0`, `apply` in `85b840cc`, `destroy` in `1b8c753d`. Wave-level parallelism and funding-as-a-node are not.
8. A live dev bring-up on this branch — the ledger's claim path is unproven until then.

`0efc0eb2` gives the build an identity. A clean tree digests to its commit; a dirty one to the commit plus a hash of what differs, so an uncommitted edit is a different build — and edit-then-revert digests back to the clean value, because the hash covers contents rather than paths. `oxide build` runs it and records the result in `.oxide-build/` (gitignored: it describes the checkout, not the repo); `oxide build --check` reports whether that record still matches. `build` leaves `STEPS`, and `artifacts-current` becomes a precondition of every step that reads what the build produced, so a stale artifact is a line in the preflight report rather than a contract deployed from code nobody is looking at.

`5b752358` closes the hole that opened with it: `deploy.yml` ran `oxide version deploy` and relied on the `build` step, and the dispatcher's cold start builds from bash before any TypeScript exists to record it — so the deploy that triggered the build would have failed its own artifacts check. `oxide build --record` records without building, the cold start calls it once `repo.sh` has produced the CLI, and the workflow now builds explicitly.

Two halves of §3.5 are deliberately not done. Artifacts are not published *under* the digest — images already tag by (env, commit), but the noir vks, forge's `out/` and the EIF do not, and moving them is the larger piece. And the manifest is unchanged: it already carries `gitSha`, which equals the digest whenever the tree is clean, which is always true in CI; carrying the dirty suffix would mean changing the manifest schema.

**What that costs, stated plainly — this is a laptop guard, not a CI mechanism.** Accepted as such on 2026-08-17 rather than pursued further.

- It answers one question: has the source moved since the last build. It never inspects an artifact, so deleting `out/` leaves the check passing.
- **It cannot fail in CI.** `deploy.yml` is one job on one runner: checkout, build, deploy, same clone, nothing edits the tree between the two steps. The check is a tautology there.
- Committing the digest would not change that, because on a clean tree the digest *is* the commit, and the manifest already records `gitSha`.
- What it does buy: a laptop can no longer deploy contracts compiled from source it has since edited, and `build` is now separable from `deploy`, which is the seam artifact publishing would need.

The CI prize — build once, any runner deploys it, no toolchain required — lives entirely in publishing artifacts under the digest, which is not done. Images already tag by (env, commit); the noir vks, forge's `out/` and the EIF have no home keyed by anything.

`400b57d0` is §4's descriptive half. The ordering that lived in a runbook is eighteen `(unit, operation)` nodes with declared edges, and `oxide env plan --env <e> [--version <v>]` walks it, evaluates every node's preconditions in one pass and prints the graph in waves. It applies nothing. Ordering is Kahn's rather than declaration order, so a mis-declared edge is a cycle a test catches instead of a deploy that runs backwards.

Run against live dev it produced, in one pass, what the last bring-up discovered serially over hours: `ens-domain` unseeded, the L1/L2 tuple absent, no fleet or PCR0, and `oxide/dev/l1-rpc-url` holding no value — one of the thirteen hard-deleted secrets, surfacing as a named blocker rather than as a mid-run failure. The AccountRegistry and the staged services survive. Eleven blocking preconditions across eighteen nodes.

Two node names in §4.1's graph were wrong and are corrected here: `env:fund-subsidies` is `env:fund-fpc` (the subsidy minting stayed in the protocol), and there is no `protocol:build-enclave` node — the repo build left the graph entirely when it became a prerequisite.

`e906dd99` is §4.2's prompts-and-policy half, and it closed a hole rather than tidying one. Both TypeScript confirmation gates skipped themselves when stdin was not a terminal: `steps/portal_contracts.ts` asked only `if (!autoYes && process.stdin.isTTY)` and `teardown.ts` returned early on `a.yes || !process.stdin.isTTY`. Piping either command through `tee` did not fail to ask — it proceeded without asking. The archived learning "never pipe an `oxide` command that can prompt" had found the symptom and not the consequence.

Approval is a decision an entrypoint makes now, not a question a step asks. `deploy-lib/src/approval.ts` holds `approvalFor(env)` — prod asks a human, dev and staging approve themselves — and `confirmPhrase`, the single place that reads stdin, which throws without a terminal. `version deploy` asks once before anything runs and passes the answer down; `portal-contracts` takes `approved` and refuses without it. A teardown always asks regardless of env: that an environment is disposable argues for tearing it down, not for doing it unasked.

**Behaviour change:** `oxide version deploy --env dev` no longer prompts before broadcasting. That is the policy §4.2 asks for, and it is what lets an orchestrator drive the units at all. The bash halves — `bootstrap.sh`, `contracts.sh`, `terraform-stack.sh` — were left alone: their `read -r -p` already fails closed on a dead stdin, so they are safe to drive with `--yes` when `env apply` exists.

`85b840cc` walks it. Nodes run as the command `plan` printed for them, so the orchestrator runs what it said it would and the bash and TypeScript halves are driven identically. `--only`, `--from` and `--to` narrow the walk by node; `d989cfb3` then removed `--from`/`--to` from the units, which is where §4.3 says they do not belong — the units keep `--only`, because that is how the graph drives a single node. The confirmation lives here and nowhere else. A node needing a value only a person has — the relayer key — stops the walk after the work it can do, and names both the command to run and the node to resume from; the ellipsis in a row's command is the mark of that, so it is also the test.

`1b8c753d` inverts it, and closes finding 26 on the way. `infra/resolver/services` appeared in no destroy wave, which is why the 2026-08-17 teardown needed five tfvars synthesized by hand; `destroyResolverServicesStack` now sits beside the apply whose variables it reproduces, with inert image references because nothing is built to tear something down. The walk itself is a declared sequence rather than the graph reversed node by node: the inverses are coarser than the nodes that made them — one `version teardown` undoes every protocol node and the relayer host at once — and reversing would run it seven times. Nodes with no inverse are absent rather than skipped, because contracts on chain and a registry record outlive the compute.

**A destroy always asks, whatever the env approves for a deploy.** The first cut used `approve()`, which auto-approves dev — right for shipping something, wrong for removing it.

Landed since, outside that list: `3becbc7a` gives `resolver apply` the preflight the other units have — including the hand-seeded `ens-domain`, whose absence is what `--from services` has been working around — and makes the ledger say out loud when a task's outputs exceed SSM's limit instead of dropping the record silently.

Steps 2-4 are worth doing even if everything after them is rejected.

---

## Part 3 — The archive

Ten documents from the poc moved to `Work/projects/oxide-deploy-overhaul/archive/` on 2026-08-17. They are frozen at the poc's end state and are not maintained. Consult them for reasoning, not for current fact.

| Document | What it holds |
| --- | --- |
| `oxide-session-handover.md` | the poc's own entry point — state, decisions, next steps as of 2026-08-17 |
| `oxide-dev-bringup-findings.md` | all 30 findings in full, with the evidence and the spend |
| `oxide-dev-bringup-runbook.md` | the phase list, now a record of a completed pass |
| `oxide-dev-funding.md` | funding the dev signers on Sepolia; addresses read from SSM |
| `oxide-chaff-sweep-brief.md` | what was cut, what was answered, what was left |
| `oxide-app-layer-extraction-brief.md` | the resolver-layer extraction, as built |
| `oxide-bringup-sequence.md` | empty account to serving version, surveyed from source |
| `oxide-cloud-infra-map.md` | the infra map, threat-model prep |
| `oxide-deploy-pipeline-orientation.md` | pipeline orientation plus the prod-automation pushback |
| `oxide-deploy-overhaul-proposal.md` | the stale 2026-08-16 copy; the current one lives beside this document |
