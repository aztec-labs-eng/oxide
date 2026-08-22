---
type: proposal
title: "oxide — deploy overhaul: three units, one orchestrator, no laptop"
status: PROPOSAL. Written 2026-08-16, assuming the dev v1 bring-up on `rq/terraform-control-poc` completes. Supersedes nothing yet — this is the argument for the next branch, not a record of one.
tags: [oxide, deploy, ci, architecture, proposal]
branch: rq/terraform-control-poc
related: [oxide-session-handover, oxide-dev-bringup-findings, oxide-deploy-pipeline-orientation, oxide-protocol-periphery-seam-findings]
created: 2026-08-16
---

# Deploy overhaul

This assumes dev `v1` came up and was proven. That is the point at which the current deploy has done its job and earned the right to be replaced: it works, we know exactly where it hurts, and we have two days of evidence rather than opinion.

The short version: **the step pipeline is the right shape for exactly one of the three units and the wrong shape for the other two, and we applied it to all three.** Everything that feels bloated follows from that. This proposes ripping the pipeline out of two units, rebuilding it properly in the third, and putting the ordering that currently hides inside units into an orchestrator that is allowed to be messy because ordering is genuinely messy.

---

## 1. The thesis

Contract deployment is irreversible. Everything else in this estate is convergent.

A `forge script --broadcast` either happened or did not, cannot be undone, and costs real money to repeat. That is a one-shot pipeline, and it needs a ledger, ordered tasks and resumption. Terraform roots, container images on hosts, a Lambda behind an API, an ENS record — all of those are desired-state problems where the correct operation is "make it so", run as many times as you like.

We have this exactly backwards in both directions. The irreversible half runs on ad hoc booleans in SSM with no locking. The convergent half runs on a step pipeline with `--from/--to/--only` flags it does not need, because Terraform already converges. The `oxide` dispatcher unified the *surface* of these two models without unifying their *semantics*, which is why the estate reads as coherent from the outside and mismatched from the inside.

That mismatch is the thing to fix. Not the naming, not the file layout, not the line count.

---

## 2. What is actually wrong

Each of these is evidenced by something that happened, not by taste.

### 2.1 The idempotency model is not a model

Every step gates on a bespoke predicate — `hasPortal()`, `hasContracts()`, `getFleet()`, `hasL2Token()` — and in `portal-contracts` that flag is the **first** of nine sequential writes after two broadcasts. Nine steps, nine independently-invented resumption stories, no shared invariant.

On 2026-08-16 the withdrawal-subsidy-manager broadcast died on an Infura 429. That left nine contracts on chain and zero SSM state, which was the *benign* half of the window. The malicious half is one write later: die after `setPortal()` and before `setPool()`, and the gate says done when it is not, forever, silently.

This is the single biggest defect and everything else is downstream of it.

### 2.2 The step boundary is not a transaction boundary

`portal-contracts` performs two broadcasts and nine writes with no unit that either fully happened or fully did not. The same repository contains a tool with exactly that primitive — Terraform's state file, with locking and plan/apply — and the TypeScript half reimplements a state machine without any of its invariants. We built a worse Terraform next to Terraform.

### 2.3 The declared isolation is already false

`version_cli.ts` states plainly: *"The only thing it needs from unit 1 is the env's AccountRegistry address; it needs nothing from unit 3."* Unit 3 is the relayer.

`fund-subsidies` tops the FPCFunder up and then blocks for ten minutes waiting for a `Funded` event, failing with *"is a relayer running"*. Strictly the call is permissionless and any party could make it; in practice, on a fresh environment, the only party is our relayer. So the isolation claim is true in theory and false every time it matters — which is the worst kind of true.

The dependency is real. It belongs in a dependency graph, visible, not buried as step 5 of 8 inside a unit whose header says it has no such dependency.

### 2.4 Recovery artifacts live outside the state that gates on them

Nine deployed contract addresses existed only in `l1-contracts/out/oxide-deploy-manifest.json` — produced by forge, gitignored, laptop-local, owned by nobody in the deploy. It saved the 2026-08-16 recovery purely because the retry happened on the same machine. On a fresh runner it is absent and "just re-run" silently becomes "redeploy everything".

A step's durable output must live in the same store as the thing that gates on it. This one does not, and the gap is invisible until the day the filesystem changes underneath you.

### 2.5 The shell/TypeScript seam is arbitrary, and it costs correctness

The stated rule is that "genuinely-shell steps" are spawned from `deploy/`. But `build/repo.sh` is orchestration — six sequential bootstraps in dependency order — and needs shell for none of it.

Both bugs found on 2026-08-16 were in shell:

- `base64 -w0 <file>` in `deploy/util/lib.sh` — GNU-only, so every service-host stage failed the first time it ran from a Mac.
- `build/repo.sh` running `yarn install` without the packages-token guard that already existed twelve lines away in a file it did not source.

Neither was reachable by a test. The TypeScript half has tests and did not produce a comparable defect. That is not a coincidence; it is the seam being in the wrong place.

### 2.6 The guards are incident sediment

`steps/portal_contracts.ts` resolves eleven inputs, builds a forge environment, prompts for confirmation, chain-guards, balance-guards, broadcasts twice, writes nine times, and runs best-effort Etherscan verification. Six responsibilities, with the `--plan` path duplicating a slice of the setup.

Every one of those guards exists because something failed once, and each was added in place rather than prompting a revision of the model. The fence — *"propose, never cut"* on `deploy/contracts.sh`, `steps/portal_contracts.ts`, `steps/registry_contracts.ts`, `l1-contracts/**` — institutionalises that ratchet. It was the right call while the estate had never been run against AWS. It is now protecting the file that most needs rewriting.

**The fence comes off `steps/portal_contracts.ts` before this work starts.** It stays on `l1-contracts/**`.

### 2.7 The naming does not match the extraction

The units landed as protocol / resolver / relayer. The steps inside them mix three ontologies:

- layer — `portal-contracts`, `l2-contracts`
- component — `enclave-fleet`
- verb — `fleet-launch`, `fund-subsidies`, `publish-version`

and the resolver has `services` nested inside `resolver services`. The numeric prefixes encode an ordering that the array literal already encodes and that `--from/--to` already exposes; their only real effect is to make inserting a step feel expensive.

This is cosmetic relative to everything above. It is listed because it is the thing you notice first and it is worth fixing while the files are open, not as a task of its own.

---

## 3. The new shape

### 3.1 Reframe the units by lifecycle, not by component

| Unit | What it is | Lifecycle | Correct model |
| --- | --- | --- | --- |
| **protocol** | portal (L1 contracts) + enclave (TEE fleet, attestation, registration) | versioned, immutable once deployed, one-shot | ledgered task pipeline |
| **relayer** | a service watching L1/L2 and submitting | per (env, version), restartable, stateful | reconcile |
| **resolver** | the user-facing edge and the pointer at a version | per env, mutable | reconcile + one atomic flip |

The protocol is a **release artifact**. The relayer is a **running service**. The resolver is a **pointer**. Those three want three different mechanisms, and today they share one.

Naming the protocol's two halves explicitly — **portal** and **enclave** — is worth doing. They are joined at exactly one task (`register`, which takes an attestation to L1 and then L2), and naming the join makes the seam visible instead of implied by step numbering.

### 3.2 protocol: a ledgered task pipeline

Keep steps. This is the one place they belong. Rebuild them on three primitives:

**A ledger.** One SSM path per task:

```
/oxide/<env>/versions/<v>/ledger/<task> = {
  status: "running" | "complete",
  inputsHash: "<sha256 of the task's declared inputs>",
  outputs: { … },
  startedAt, completedAt, runId
}
```

Gate on `status == "complete" && inputsHash == current`. Write it **last**. Write `running` first, with `Overwrite=false`, which doubles as the lock — a second runner colliding on a live task fails loudly instead of racing.

That deletes every bespoke `has*` predicate, and it turns "partial state that looks done" into "partial state that re-runs".

**Declared inputs and outputs.** Each task declares what it reads and what it produces. The inputs hash falls out of the declaration rather than being hand-maintained, so changing a seed input invalidates exactly the tasks that consumed it and nothing else. `--force` stops being a boolean threaded through every signature and becomes one orchestrator-level flag meaning "ignore the ledger".

**Outputs are the artifact.** The forge manifest becomes the `deploy-portal` task's declared output, written to the ledger. Recovery is then reading state, not hoping a gitignored file survived. The release manifest we publish today is derived from the ledger rather than assembled from nine separately-written SSM keys.

Tasks, renamed by verb, prefixes dropped:

```
build            → digest of the repo build (see 3.5)
deploy-portal    → the L1 tuple + subsidy managers
deploy-l2-token  → the L2 side
build-enclave    → EIF build + measurement
register-enclave → attestation → L1 → L2, renounce portal ownership
prove            → smoke
publish          → the version manifest
```

`fund-subsidies` leaves the protocol entirely. See 3.6.

**Content-addressing.** A protocol version is a function of (env, commit, seed inputs). Same inputs, same version, and re-running is safe by construction. That is what makes an unattended CI run defensible rather than merely automated.

### 3.3 relayer: pure reconcile, no steps

The relayer is a Terraform root plus an image tag plus a systemd unit. There is no ordered pipeline here at all — `stage` already applies a root and restarts a unit. Collapse it:

```
oxide relayer apply --env dev --version v1 [--plan]
```

Idempotent by construction. The one imperative act, seeding the L1 signer, becomes an `ensure` inside apply rather than a separate verb an operator must remember. The signer is a raw hex key today; it should move to the key registry with the others, at which point seeding disappears entirely.

### 3.4 resolver: separate the infrastructure from the pointer

Today `resolver services` conflates two things with completely different risk profiles: standing up infrastructure, and changing what users reach.

```
oxide resolver apply   --env dev [--plan]              # reconcile: TF roots, images, units, ENS
oxide resolver cutover --env dev --version v1 [--plan] # the pointer, and nothing else
```

Cutover is the only user-visible state change in the entire estate. It deserves to be one verb, with a plan, and with a rollback that is literally the same command naming the previous version. It should touch nothing but the record and the watcher binding — which is close to what it does today, and is the part of the current design most worth preserving.

### 3.5 Build is not a deploy step

`build` produces artifacts identified by content. It is a *prerequisite*, not a stage of deployment, and treating it as step 0 of 8 is why a laptop-shell assumption (`GITHUB_PACKAGES_TOKEN`) could sit undetected inside the deploy path.

Give the build its own identity — a digest over the repo state — publish artifacts under it, and have deploy tasks consume a digest rather than trigger a build. Then CI builds once and the deploy is pure.

This also fixes the seam: shell survives only where it wraps a foreign binary with no library form (forge, docker, SSM payload delivery). Orchestration moves to TypeScript, where it can be tested.

---

## 4. The messy layer on top

The three units above are clean because each has one model. Ordering across them is genuinely not clean, and pretending otherwise is how `fund-subsidies` ended up inside the protocol.

So: one orchestrator, explicitly allowed to be messy, holding everything the units should not know.

```
oxide env plan    --env dev
oxide env apply   --env dev [--from <node>] [--to <node>] [--only <node>] [--auto]
oxide env destroy --env dev
```

### 4.1 It is a graph, not a list

Nodes are `(unit, operation)`. Edges are declared dependencies. `plan` prints the graph and what it intends to do; `apply` walks it.

The bring-up we ran by hand becomes data:

```
bootstrap(protocol) ─┐
bootstrap(resolver) ─┼─→ protocol:deploy-portal ─→ protocol:deploy-l2-token ─→ protocol:build-enclave
bootstrap(relayer)  ─┘                                                              │
                                                                                    ▼
                              relayer:apply ←──────────────────────── protocol:register-enclave
                                    │                                               │
                                    ▼                                               ▼
                              env:fund-subsidies ─────────────────────→ protocol:prove ─→ protocol:publish
                                                                                    │
                                                                                    ▼
                                                                          resolver:cutover
```

The three bootstrap trees fan out in parallel — proven on 2026-08-15, no contention, separate state prefixes and per-key S3 locks. The relayer edge into `fund-subsidies` is the dependency section 2.3 says is currently hidden. Drawn, it is obvious.

### 4.2 What moves up here, out of the units

- **Ordering.** All of it.
- **Prompts and auto-yes.** Today `--yes`/`AUTO_YES` is scattered across `bootstrap.sh`, `contracts.sh`, `terraform-stack.sh` and `l1.ts`. Units become non-interactive, always. The orchestrator owns confirmation, and policy is per-env: dev auto-approves, prod requires an approval gate.
- **Funding.** A precondition node with a threshold top-up, not a manual detour. The 2026-08-16 run stalled twice on funding — once on Sepolia ETH, once on 100 FEE the deployer could not mint. Both are checkable before anything broadcasts, and both are automatable given a funder key.
- **Teardown.** A first-class inverse walk of the same graph. It has never been run. Nightly CI would exercise it, which is the only reason it would ever be trustworthy.

### 4.3 What we keep from the steps approach

The step machinery got real things right and they should survive:

- **`--from/--to/--only` is genuinely good ergonomics** for a human recovering from a failure. It moves up to the orchestrator, where "resume from where it broke" is the actual need. The units do not need it: the protocol is ledgered, the other two converge.
- **Preflight over postmortem.** The fee-asset check that stopped `l2-contracts` *before* broadcasting, and the chain-id and balance guards in `portal-contracts`, are the pattern to generalise. Every node declares preconditions; `plan` evaluates them all up front and reports every failure at once, rather than discovering them one restart at a time. On 2026-08-16 we found funding gaps serially over hours; they were all knowable in the first minute.
- **The `ClaimStore` pattern.** Persisting claim coordinates immediately after the L1 bridge, before the L2 claim, is exactly right — the one place in the codebase that already takes crash-safety seriously. It is the model the ledger generalises.
- **Doc comments that explain why.** `--sender pins the script-frame msg.sender`, `Pin before bridging: the claim secret is the only spend path`. Keep this standard. It is the best thing about the current code.

---

## 5. Why this is CI-compatible, specifically

Not "cleaner". These are the concrete blockers a fresh runner hits today:

| Blocker today | Fixed by |
| --- | --- |
| Recovery depends on gitignored `out/` and `broadcast/` surviving | ledger holds task outputs (3.2) |
| Gate written first ⇒ partial state reads as complete | ledger written last (3.2) |
| No locking on the TypeScript half | `Overwrite=false` claim on `running` (3.2) |
| Interactive prompts inside units | policy at the orchestrator (4.2) |
| `GITHUB_PACKAGES_TOKEN` assumed from the operator's shell | build is a prerequisite with its own identity; in Actions the token is `secrets.GITHUB_TOKEN` with `packages: read` (3.5) |
| Funding discovered serially, mid-run | preconditions evaluated in `plan` (4.3) |
| Teardown never executed | inverse graph walk, run nightly (4.2) |
| Ordering across units invisible | declared edges (4.1) |

The authorization question is settled and not reopened here: prod is in scope, gated on a hard-to-reach OIDC ref with GitHub Environments per stage, and that role takes the place of the SSO admin role rather than pretending the privilege shrank.

---

## 6. Honest counter-arguments

Written because the proposal is weaker without them.

1. **A ledger centralises correctness and also centralises blast radius.** One bug in the ledger is a bug in every task. Today's nine bespoke gates are worse on average and better in the worst case. Mitigation is that the ledger is small, pure and testable in a way that nine gates spread across nine files are not — but it is a real trade, not a free win.

2. **One-way operations are not fixed by any of this.** `register-enclave` renounces portal ownership. No ledger, no retry flag and no graph makes that resumable. It needs a written SOP describing what is true on each side of the failure, and it needs to be the last thing in its task, not the first.

3. **The reconcile framing assumes Terraform genuinely covers the relayer and resolver.** It mostly does, but on 2026-08-16 an orphaned `oxide-resolver-gateway-dev` Lambda existed in AWS and not in state, and an empty `health_check_custom_config {}` block was silently dropped. Convergence is only as good as the coverage. Verify before committing to "no steps here".

4. **Eight tasks and three units may not justify a framework.** This is the strongest objection. If the estate were staying hand-run, the honest answer would be to fix the gate ordering and the durable-artifact problem and stop. The framework earns its cost specifically because unattended CI removes filesystem recovery — not because it is tidier.

5. **This is a rewrite of the part of the system that spends money.** Every mistake is a Sepolia redeploy at minimum and a prod incident at worst. Sequencing below is built around that.

---

## 7. Sequencing

Ordered so that each step is independently valuable and nothing depends on the whole thing landing.

1. **Lift the fence on `steps/portal_contracts.ts`.** Nothing else can proceed honestly while the file most in need of revision is protected. `l1-contracts/**` stays fenced.
2. **Ledger for the protocol only.** Replace the `has*` gates and the nine `set*` calls. Write last, claim first, hash the declared inputs. Highest value, smallest surface, and it is the fix for the failure window we hit this week.
3. **Durable task outputs.** Forge's manifest into the ledger. This is the single change that makes `deploy-portal` safe on a fresh runner, and it is small.
4. **Preconditions in `plan`.** Every funding, credential and chain check evaluated up front, reported together. Cheap, and it removes the serial-discovery pain immediately.
5. **Collapse the relayer to `apply`.** No steps. Small, and it validates the reconcile framing on the simplest unit before betting the resolver on it.
6. **Split `resolver apply` from `resolver cutover`.**
7. **Build becomes a prerequisite with a digest**, and the shell seam collapses behind it.
8. **The orchestrator**, once the units are stable enough that the graph is a description rather than a design.
9. **`dev-bringup.yml`** — dispatch and nightly, fanning out the bootstraps, joining, running the graph to `publish`, then destroying. The teardown is what makes it repeatable rather than cost-accumulating, and it exercises the one path never yet run.

Steps 2–4 are worth doing even if everything after them is rejected.

---

## 8. What this is not

- Not a rename exercise. The naming in 2.7 gets fixed while those files are open and never as work of its own.
- Not a Terraform migration. Terraform's share of the estate is roughly right; the argument is that the TypeScript half should stop imitating it badly and either use it or be honest about being a one-shot pipeline.
- Not a change to the trust model. That was settled: prod in scope, OIDC ref plus environment gates.
- Not urgent for prod. Prod runs `requiresRelayer: false` and `doesEns: false` and has a different shape. Dev is the environment that has to be stood up and torn down repeatedly, so dev is what justifies the work.

---

## 9. Deferred: deterministic contract addresses

Investigated 2026-08-17, deferred by choice rather than by finding. Written down with its homework done so it is a decision waiting, not a conversation to have again.

### 9.1 The argument

Sections 2 and 3 assume contract deployment is irreversible and therefore needs a one-shot ledgered pipeline. That is only true because the addresses are unpredictable. `DeployOxide.s.sol:123-152` deploys every contract with plain `new` — CREATE, so the address depends on the deployer's nonce. That is *why* forge writes a manifest, why the manifest is load-bearing, why losing a gitignored file means redeploying, and why a gate is needed to answer "did this already happen?".

Deploy with `new{salt: …}` and the address becomes a pure function of (factory, salt, initcode-including-constructor-args). "Has the portal been deployed?" becomes `extcodesize(computed) > 0` — read from the chain, with no state store, no lock and no manifest. Wrap each deploy in a `_deployOrReuse` helper (CREATE2 to a live address reverts, so check first) and the script becomes idempotent: re-run it after a mid-script failure and it skips what landed and deploys what did not. Section 3.2's content-addressing aspiration becomes literally true, because the salt *is* the content address.

This would dissolve most of sections 3, 4 and 7 rather than implement them, and it is what counter-argument 6.4 — "eight tasks and three units may not justify a framework" — was pointing at.

### 9.2 What was checked, and what it costs

- **EOAs cannot execute CREATE2.** It is a contract-only opcode. Foundry routes `new C{salt: s}()` through the canonical deployer at `0x4e59b44847b379578588920cA78FbF26c0B4956C`, so the deployer of record becomes that factory rather than our KMS key, and `msg.sender` inside every constructor changes with it.
- **No constructor takes its owner from `msg.sender`.** Every owner is an explicit argument (`new Pool(rollup, i.owner, i.accountRegistry)`, `new DepositSubsidyManager(i.owner, …)`). This was the thing most likely to kill the approach outright, and it does not.
- **The salt must include the env.** The CREATE2 address is `f(factory, salt, initcode)` and our deployer does not appear in it. `infra/oxide/bootstrap/envs/dev.tfvars` and `staging.tfvars` are both chain 11155111, so identical salt plus identical initcode across dev and staging is the same address on Sepolia.
- **The salt must be derived, never generated.** `keccak256(env ‖ version ‖ name)` recomputes from the command line on any machine. A random salt would have to be persisted, which rebuilds the manifest and makes the whole exercise circular. `steps/l2_contracts.ts:108` is already in that trap: it passes no salt, so aztec.js generates a random one and the L2 token's address is an unrecoverable run artifact.
- **`bytecode_hash` is unset in `l1-contracts/foundry.toml`, so it defaults to `ipfs`.** The metadata hash is appended to the deployed bytecode and covers source content and compiler settings, so editing a comment in a transitively-imported file moves the address. `solc`, `evm_version` and `optimizer_runs` are already pinned, which is most of the battle; stable addresses want `bytecode_hash = "none"`, which trades against Etherscan verification.
- **Constructor args must be pinned first.** `rollup` and `rollupVersion` are resolved live from the Aztec node at `l1.ts:143`. Determinism is worth nothing until those are fixed inputs, so that work comes first either way.
- **Front-running the shared factory is real but mild.** Anyone can call it with our salt and initcode; since the initcode carries the constructor args, what they deploy is byte-identical to what we would have. The consequence is our transaction reverting on an occupied address, which `_deployOrReuse` turns into a no-op.
- **It changes `l1-contracts/script/**`,** which is inside the fence section 2.6 keeps on. It also wants a testnet dry-run of its own before anything else.

### 9.3 The cheapest way to settle it

Deploy the simplest contract in `DeployOxide.s.sol` — `OperationExecutor`, no constructor args — with a salt against Sepolia, and demonstrate address derivation plus re-run-is-a-no-op. About a day. It settles the factory routing, the `msg.sender` question, the env-in-salt requirement and the metadata-hash question empirically.

### 9.4 What determinism does not fix

A few acts are genuinely one-shot and no addressing scheme helps: `register-enclave` renouncing portal ownership, the funding transfers, and the L1→L2 bridge claim. `ClaimStore` (`state.ts:538`) already handles the hardest of those correctly. Whatever ledger survives is small enough to not be a framework. Determinism also buys no speed — that is the separate build-digest and graph argument in 3.5 and 4.1.

---

## 10. Per-contract state: we already have it and discard it

Forge writes a full per-contract record of every run to `l1-contracts/broadcast/<script>/<chainId>/run-latest.json` — each deployed contract with its name, address, transaction hash and receipt, plus the git commit and a timestamp, written as the run proceeds. The record of the 2026-08-16 run was still on disk when this was investigated, listing all nine CREATEs and the three post-deploy CALLs.

We discarded it for a structural reason rather than a considered one: `l1.ts` shells out with `execFileSync` and observes only an exit code, then reads the summary manifest afterwards. Nothing on the TypeScript side ever sees an individual deployment, and `broadcast/` is gitignored, so the record was laptop-local and died with the working directory.

The resolution taken in commit `c5e07be8`: **per-contract record, per-task gate.** The ledger's `outputs` carry forge's broadcast record, so recovery reads addresses, transaction hashes and the commit from state; the gate stays at task granularity because forge decides what is sent inside one script run and cannot be driven contract by contract from outside.

**Resume semantics this gives us:** resume at the last incomplete task, and redeploy every contract in that task. Completed tasks are skipped. If `deploy-portal` dies at contract 5 of 8, the re-run deploys all 8 again and the 5 that landed are orphans — recorded, with their addresses and costs, but unreferenced. `forge script --resume` would give true per-contract skip by replaying from that same broadcast file, and is deliberately not used: it matches transactions by replaying the script, so it misbehaves when the script's logic or the nonce moved, and it makes the recovery path behave differently from the normal path. Worth revisiting once the ledger is proven.

**Open before this reaches staging or prod:** an environment deployed before the ledger existed has published addresses but no ledger record, so the first run of `portal-contracts` there would treat `deploy-portal` as never done and redeploy it. Dev is unaffected (it is being torn down). The adoption path is a one-time shim that seeds a `complete` record from the existing published addresses when they are present and no record is.
