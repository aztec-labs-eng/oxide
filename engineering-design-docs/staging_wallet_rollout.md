# Staging wallet rollout with existing users

Status: R1–R8 implementation and staging rehearsal added on 2026-09-16; live acceptance remains pending. Target: `https://wallet.staging.zk.money`. This document does not authorize a live apply, publication, contract transaction or merge. The current session remains code-and-plan only.

## Decision

Use the new deployment framework to adopt the current staging deployment first. The first canonical release must create **zero L1 contracts and zero L2 contracts**. Keep the current registry, account addresses, token balances, ClaimFPC, profile identity, browser origin and passkey relying party. This first release proves that changing the deployment tool does not require changing the protocol.

Then enable the new protocol through a separate release, only where the live contracts cannot satisfy its requirements. Reuse each compatible contract at its existing address. Deploy the dependency closure of the required changes, not every contract that the new CREATE2 recipe predicts. Keep the old deployment operational while it holds funds or serves outstanding deposits, withdrawals and paylinks.

The previous `fresh` generation plan is useful for isolated new-account tests. It is not the canonical rollout: a new registry loses the existing name mappings, and another hostname has another browser storage origin even when its passkeys use the same relying party. Do not promote the prepared `staging-gen-v10` profile as the canonical profile.

The framework now has explicit adoption, mixed-resource and canonical-release paths. Section 4 records their implementation and checks. A live saved plan still needs an authenticated baseline and the historical artifact catalog. Changing the desired frontend URL alone is not sufficient.

## 1. Checked baseline

The Oxide stack has 18 layers. `gh stack rebase --remote origin` completed against `origin/main` at `21ae2285a57be3dba3ce138281413c3d1719f6e0`. Every layer already contained that commit; the rebase changed no branch head. The implementation at the start of this plan is Oxide #842, `034f15d025b70cd4c58c634f2b7ebeabf6285804`.

Wallet baseline: #1791 at `6b19565211b230c0ea8c849beb25d221f9884ffe`, in `/home/mitch/.herdr/worktrees/obsidion-wallet/mitch-desired-wallet-source-exits`. Its Oxide vendor pin is `43eda74eb088c7fe2699e129acd99e8eebf970c1`. Reconcile public interfaces before changing that pin; a rebase by itself is not a protocol upgrade.

Read-only public checks on 2026-09-16 found:

| Item | Observed value |
| --- | --- |
| Canonical profile | `https://cdn.staging.zk.money/profiles/staging-v5.json`; `profileId=staging-v5`; `current=0.11.0` |
| Profile bytes SHA256 | `860c817ed35c0b013555e04371a1f5cc41491743d57ef28a176fa5dad586a769` |
| Historical profile versions | `0.1.0` through `0.11.0` |
| Oxide manifest | `https://d1g9k2awa2mp7i.cloudfront.net/staging.v4.json`; v6–v9 present |
| Manifest bytes SHA256 | `a2a270264e56eb1d8a26f3cad02984ed24edf55dd3c80e025195021af10f50db` |
| Current portal | v9, `0x06ae7d15becd611bb8b8eac839efbeacdf705b84` |
| NameRegistry | `0xd27865e8b57d0c60d65ec86ba5fb9365a756b539` |
| AccountMetadataRegistry | `0x523bf3270084766b9ff136845d5ca0523c196fe4` |
| NamePortal | `0xe223cdd522e0e5170ca96b122afeaf08fb46a0af` |
| Account factory | `0x1698667862c51bb5c3d933c824dd3d16924ab20c` |
| Account implementation | `0x9019d80baee2d330be7ded5a233d252402b1a5d8` |
| SIPA factory | `0x15e602075ba71d34803fa8afccdb6e3b38c5493e` |
| Current ClaimFPC | `0x1dba520d1cdb04044e9d46483ad39aeb4280fc7866e9fcaba6c60980f0273538` |
| L1 and rollup | Sepolia `11155111`; rollup version `1821665230` |
| Account API | `https://account.staging.zk.money` |
| Browser passkey RP | Wallet configuration declares `staging.zk.money`; preserve `VITE_PASSKEY_ENVIRONMENT=staging` |

At Sepolia block `11718799`, the registry still pointed to the recorded metadata registry, resolver and registration controller. Its owner is the declared Oxide deployer. The v9 portal owner is zero. The SIPA factory accepted the legacy `predictSIPA(...,address,...)` signature and reverted for `predictSIPA(...,bytes32,...)` with a valid 248-bit commitment. The wallet's existing `validateFactoryOnChain` check passed for the current account factory. That proves code presence and address-derivation parity, not every account operation or recovery path.

The canonical wallet's `build-target.json` and `passkey-target.json` returned HTTP 401. They were not bypassed or treated as missing. Obtain their authenticated values and the backing S3 object versions before release review. No assertion about the current hosted bundle revision follows from the profile's `gitSha` alone.

Evidence from this session is in `/tmp/oxide-canonical-staging-inventory/`: `profile.json`, `manifest.json`, `chain.json` and `account-factory.json`. Refresh this inventory immediately before planning; these hashes are comparison baselines, not permanent desired values. The earlier fresh-generation profile is not a current canonical snapshot.

## 2. User continuity requirements

The acceptance criteria are observable user outcomes:

- A registered user opens the same URL, unlocks with the same passkey and sees the same L1 account, L2 account, name and balances. No new registration, seed import, storage clear or compulsory transfer is requested.
- The same passkey also recovers that account in a clean browser profile. A warm local cache must not conceal a wrong factory prediction.
- An existing session and a tab kept open across publication can finish their original operation. A reload must not select another token, ClaimFPC or paylink class for that operation.
- A funded old deposit address, including an address displayed before cutover but funded afterwards, remains settleable or recoverable through its original protocol. No expiry of that promise is inferred from frontend publication.
- Direct and email paylinks created before release remain claimable and refundable. Withdrawal and swap quotes bind the actual source token and deployment.
- Existing profile entries and manifest tuples remain intact. A new frontend release does not change an old tuple's factory, registry, portal, artifact class, recovery protocol or ClaimFPC.
- New users can register normally after release. If the upgrade needs a registration pause, display a short, explicit pause for new registrations only; existing account access and exits remain available.

Preserve the canonical origin, passkey RP, PRF derivation inputs, identity-cache schema and storage namespace. Preserve `staging-v5` for this rollup. A new application version can be appended when needed; it must not rewrite an old version. Distinguish the application release ID, protocol label and account identity generation.

## 3. Contract reuse and replacement rules

For every candidate contract, record its address, runtime code hash, source/artifact version, immutable values, linked libraries, owner and required behavior. A matching selector or nonempty code alone is insufficient. Compare creation inputs and runtime immutables separately. Historical contracts do not need to move to a CREATE2 address merely to become managed.

| Resource | First canonical release | Later protocol release |
| --- | --- | --- |
| ERC20, EntryPoint, Aztec registry/rollup, oracle, cert manager, Nitro validator | Retain | Retain unless a separate, reviewed dependency change is required. |
| NameRegistry | Retain, including all names and ownership | Retain. A registry replacement is a different migration project, not this rollout. |
| AccountMetadataRegistry and NamePortal | Retain | Retain while registry, message ABI and rollup remain compatible. Preserve metadata and notification history. |
| Account factory and implementation | Retain; derivation check passes | Retain unless a required account behavior fails a concrete test. Do not roll the factory because SIPA recovery changed elsewhere. |
| SIPA factory | Keep the existing legacy API | The live factory cannot provide the new commitment API. Add a compatible factory if enabling that protocol; retain the old factory and implementations. |
| SIPA resolver and registration controller | Retain pointers and behavior | Their factory references are immutable. If they must use a new factory, deploy compatible replacements and gate pointer changes on old-deposit proofs. |
| Pool, portal, SIPA implementations, prover submitter and subsidy managers | Retain the complete v9 tuple | Reuse compatible members only. Propagate each changed constructor input through its dependents. A label change alone must not force a replacement. |
| Refund verifiers and relation libraries | Retain | Reuse if circuit/VK, linked code and verifier behavior match. Count changed libraries as deployments too. |
| OperationExecutor | Retain | Reuse after compatibility and bytecode checks; it has no reason to change with a frontend release. |
| FPC funder and ClaimFPC | Retain addresses, config, balances and policy | Replace only if the required beneficiary, factory, policy or class changes. Keep old FPCs funded and selectable for historical operations. |
| L2 token and broadcaster | Retain exact instances and classes | A new portal requires a token bound to that portal. Reuse a compatible broadcaster; use explicit historical artifacts for old tokens. |
| Enclave EIF and fleet | Reuse exact running bytes and approved PCR0 | The renounced v9 portal cannot approve a different measurement. An enclave change requiring another PCR0 needs a new portal; keep the old fleet available. |

The first release budget is exactly zero contract creations. For the protocol release, produce a per-node replacement report before selecting a label or new salts. Report deployments, binding writes, funding transfers, infrastructure replacements and user migrations separately. Do not present a fixed contract count until this report exists.

A new ClaimFPC can enlarge the replacement set: its beneficiary can change the FPC funder, and the portal pins its funder immutably. A changed portal can force further pool bindings, subsidy contracts, L2 token and enclave inputs. Conversely, do not declare that all seven generation-scoped nodes must change if verified existing inputs still satisfy the target behavior. Minimize the required dependency closure, not only the top-level deployment count.

If the account factory must change, the old factory remains part of every existing user's identity. Resolve registered accounts against the historical factories and ClaimFPC identities before predicting an account for a new user. Never substitute the new factory's prediction for an existing registered account. A new ClaimFPC notification must be verified for each eligible old account before it is used; it does not itself prove the old account passes the new FPC's factory checks.

## 4. Required framework and wallet work

These extensions are implemented above #842 and the corresponding wallet stack. Local checks prove the behaviors listed below. They do not prove a live staging deployment or replace the browser acceptance matrix in section 5.

| Work item | Implementation | Evidence and release gate |
| --- | --- | --- |
| R1: Adopt a live label | `mode: adopted` pins actual manifest bytes, L1 code and immutable values, L2 instances, artifacts and protocol capabilities. An adoption-only graph requires external environment contracts and does not create cloud, service or contract resources. | Snapshot, capability and class checks fail on drift. A live v9 inventory and authenticated saved plan remain required. |
| R2: Select shared resources individually | `contracts.mode: mixed` accepts per-node `existing` pins. Reused nodes are read-only; tuple binding writes require explicit selection. `runtimeGeneration` isolates runtime state and resolver data without replacing the registry. | Anvil tests retain all existing nodes without a transaction, reject a wrong code hash, and propagate changed immutable dependencies. Produce the actual replacement report before the protocol release. |
| R3: Model old and new bindings | Explicit controller/resolver transitions retain previous code pins. `CompatibleRegistrationController` accepts v9 four-field registration proofs, original consent and signed terms through the retained factory and registry. New funders can be prepared before the pointer changes. | Solidity registration tests and Anvil transition/retry tests pass. The adapter targets the checked v9 protocol. Funded v9 deposits on a Sepolia fork remain an acceptance gate; do not infer compatibility with another legacy controller. |
| R4: Support the canonical frontend | `target: canonical-staging` fixes the hostname, profile, API, AWS account, region and passkey RP. Generation targets retain their restrictions. | Saved request tests reject changed desired inputs and wait for contract dependencies. The wallet workflow builds and publishes the exact reviewed revision. |
| R5: Retain the canonical account API and data | Canonical observation pins the existing ECS service, task/image identities, database parameter version, registration authority and actual test mode. It does not create a schema or run a migration. | Adapter tests reject API, authority and database drift. Capture these values with authenticated reads before planning. |
| R6: Pin and promote a release | The request includes profile bytes, artifact catalog, serving configuration, proxy identity, protected stamps and static runtime checksums. Assets are verified before entrypoints; completion is written last. | Publisher tests verify ordering, authenticated delivery and drift. Shared SQLite runtime bytes must remain unchanged until versioned URLs exist. Proxy changes require a separate plan. |
| R7: Preserve account and source identity | Historical factories and ClaimFPC policies determine account identity. Artifact loading verifies SHA256 and live class IDs. Public Oxide APIs select legacy recovery addresses, registration consent/proofs and broadcaster signatures for legacy source tuples. | Identity, sponsorship, source-exit, artifact and legacy wire-format tests pass. Existing-account browser, paylink and funded-deposit canaries remain required before promotion. |
| R8: Recover the canonical release | Content-addressed release bytes and an immutable journal precede a conditional ownership lock. Retries reload exact bytes. A residual plan must name the observed request in `supersedes`. Rollback retains all activated profile history. | Interruption, lost-response, no-write completed retry, concurrent-write and residual ownership tests pass. Older publishers and direct AWS writers still require operational coordination. |

R1, R4, R5, R6 and R8 are needed for the zero-contract-change release. R2 and R3 gate any mixed old/new protocol deployment. R7 is required whenever the candidate changes identity, artifacts or sponsorship behavior.

Relevant source boundaries: `yarn-project/scripts/src/deploy/desired/{spec,adopted_label,environment_contracts,canonical_frontend,canonical_claim_fpc,graph}.ts`; wallet `.github/scripts/canonical-{wallet,release,store}.mjs`, `packages/backend/src/canonicalPreflight.ts` and `.github/workflows/deploy-web-wallet.yml`. The wallet vendor pin is the committed public legacy API layer `fc13f74d6bb8554aec7cb844caba67be914c5ae7`; no private Oxide implementation is copied into the wallet. An HTTP 401 must be handled as authenticated observation, never as an absent object. S3 verification does not replace an authenticated browser delivery test.

Related work exists outside these stacks: Oxide `mitch-preserve-registry-roll-factory` (worktree `mitch-preserve-registry-roll-factory`) and wallet `mitch/factory-roll-user-continuity`. The inspected commits include Oxide `375722dc4` and wallet continuity work through `282b712f0`. The needed wallet identity logic is integrated into the stack. Do not run the old `--roll-account-factory` orchestration or copy its scripts around the saved-plan guards. Other worktrees remain unchanged.

## 5. End-to-end execution plan

### A. Capture and approve a release baseline

Capture the live profile and manifest bytes, authenticated bundle/passkey stamps, API image and runtime configuration, database migration state, DNS/CDN configuration, proxy version, running enclave measurements, relayer images and Terraform state lineage/serial. Read relevant contract code, owners, immutable values and L2 class IDs at recorded chain points. Record selected canary accounts and their identity, balances and pending operations; keep private material outside the report.

Resolve concurrent publishing first. The existing `deploy-web-staging` concurrency group serializes jobs, but an automatic wallet publish can still run after the reviewed release. Coordinate all canonical writers, including merges to wallet `next`, profile publication and backend deployment. Save the expected baseline and reject later drift rather than silently overwriting it.

Refresh the real bootstrap/IAM plans for this target. Do not apply the old fresh-generation plan just because it is available. A canonical adoption may need grants and imports, but not a new VPC, EIP, registry or frontend distribution. Separate the unrelated wallet WAF change. Complete Actions capacity and the required CI before dispatching the image/frontend producers.

**Gate A:** authoritative baseline complete; no unresolved account/region/host mismatch; rollback objects retained; no unrelated resource replacement in the prerequisite plan.

### B. Rehearse adoption without changing chain identity

Use the adopted-label and canonical target paths. Use an isolated scratch Terraform state to rehearse imports of resources already owned outside the new roots. Confirm the old owner/state first; move ownership once, not into two active states. Use `adopt-environment --plan-only` where applicable; it does not import L1 contracts or solve adopted-label support. Existing fleet adoption is a separate operation.

Build a desired file for canonical staging from the current baseline. Keep v9 active, keep v6–v8 and all profile history, and pin existing L1/L2 identities, runtime images and EIF bytes. Run the real desired CLI and review the complete graph, including dependencies of selected targets.

Exercise plan/apply against local chains and mocked cloud services, then rehearsal infrastructure where authorized. The unchanged plan must contain no L1/L2 creation, approval, ownership renunciation, controller/resolver change or funding transfer. After adoption, a second plan must have no changes. A changed frontend source must select only the required build and publication resources.

**Gate B:** zero chain writes for tooling adoption; zero infrastructure replacement; identical user and contract identities; stale plan and partial-import recovery tests pass.

### C. Build and test the canonical candidate

Pin both repositories and the public profile snapshot. For a frontend-only release, retain the current profile and contract selection unless a new application version entry is required. If a new entry is needed, append it with the same protocol identities and keep historical entries byte-for-byte equivalent as JSON values. Do not change ClaimFPC merely to satisfy a config builder intended for a different protocol.

Build the candidate and record source, lockfile/artifact inputs, profile hash and passkey target. First test on a separate canary hostname with test accounts; its distinct storage origin cannot prove canonical continuity. Then run the actual before/after wallet builds on `wallet.staging.zk.money` mapped to an isolated HTTPS test host, using the same browser profile and virtual authenticator. Test with a physical staging passkey provider before a live promotion.

Keep the existing account API unless the candidate requires a change. Any new API image must serve old and new clients concurrently. Database migrations must be additive and recoverable; destructive cleanup is a later release.

**Gate C:** all applicable rows in section 6 pass. Builds and public stamps alone do not satisfy this gate.

### D. Promote the zero-contract-change release

After live authorization, save the canonical frontend plan against the just-observed baseline. Recheck current desired/source hashes, account identity and allowed resource changes before apply.

Upload immutable assets without deleting files needed by open tabs. The current publisher uses shared, unhashed SQLite WASM/worker paths; either retain the exact compatible pair or introduce release-specific URLs before changing them. Replacing the pair can break an old tab even if its hashed JavaScript remains. Retain the prior proxy version and keep old API routes available.

Verify uploaded objects and the candidate profile. Switch canonical entrypoints last, invalidate the required mutable objects, and write the completion stamp only after exact readback. If a shared profile's `current` changes, prove the old bundle tolerates that profile during the transition; otherwise add a release-bound profile delivery mechanism before promotion. Do not assume several S3 writes are atomic.

Run the canonical authenticated smoke tests with one returning funded user, one clean-browser returning user and one new user. Observe API health, registration failures, relayer queues, settlement and frontend errors for a full relevant settlement window and a pre-agreed monitoring period.

**Gate D:** canonical wallet deployed through the new framework; no account recreation or forced balance migration; no new contracts. This is the first deliverable, even if the later protocol release remains blocked.

### E. Prepare only the required protocol replacements

For the protocol release, use the section 3 report to classify every resource as retain, deploy, bind, fund or retire. Re-run account and ClaimFPC compatibility checks. Retain the registry and metadata. Do not allocate a new account factory unless its specific required behavior fails.

Build and deploy new resources alongside the old deployment using saved artifact and converge plans. Preserve approved old EIF bytes and old service images. New artifact measurements, portal approvals and ownership renunciation each appear explicitly in review. Do not run an approval phase against the renounced v9 portal to update its PCR0.

A new label and ClaimFPC salt are selected only after the required inputs are fixed. Rebuild the profile and request from that graph; discard the old fresh-registry v10 candidate. Preserve historical profile identities and load their corresponding contract artifacts and source ClaimFPCs.

**Gate E:** exact replacement closure reviewed; every creation justified by code or immutable-input change; old deployment still usable; no shared pointer changed yet.

### F. Prove and execute the registration/resolver transition

Fund old deposit and registration SIPAs before the rehearsal switch, and fund another address only after the switch. The registration SIPA reads `NameRegistry.registrationController()` during execution. Merely keeping the old factory deployed does not keep that registration path alive after the pointer moves.

If the new controller cannot accept required old and new registrations, implement an explicit compatible controller/dispatch design and prove unchanged fee, beneficiary, consent and anti-replay checks. Alternatively, bound and settle all outstanding registrations under a reviewed intake pause, including late funding, and keep a real recovery path. If neither condition is proved, do not switch the pointer. Do not reopen old authorization globally as a workaround.

Inspect resolver pointers and operator metadata separately. Check all affected legacy versions, not only v9. Keep the old circuit key, resolvers, watchers and storage available where needed. A shared registry also means shared database/cache keys unless the runtime explicitly scopes by deployment; prove there are no destructive schema changes, cursor resets, duplicate sweeps or competing writers.

Deploy wallet compatibility before activating any new default. If a new ClaimFPC is necessary, complete required name notifications and eligibility checks before using it. Fund the new paths, publish the additive manifest/profile, and perform reviewed pointer changes only after the new services are healthy. Keep new registrations paused across any interval in which controller, API and frontend defaults disagree.

**Gate F:** old funded deposits settle or use their documented recovery path; existing accounts retain identity; new registrations succeed; old and new clients can coexist; no history is removed.

### G. Promote the upgraded canonical wallet

Repeat the canonical publication procedure with a compatibility build that understands both generations. Existing balances remain visible and usable on their original token. Make any optional balance move explicit and resumable; do not move funds automatically because the active profile changed. New incoming deposits can select the new deployment only after its resolver and settlement checks pass.

Keep old fleets, relayers, account API paths, FPC funding and static assets until their obligations are independently cleared. Do not freeze or retire the old portal as part of frontend publication. Retirement requires a separate plan with settlement/refund evidence and a recovery route for users who return later.

## 6. End-to-end acceptance matrix

Use the real saved-plan CLI for orchestration tests and real local L1/L2 transactions for contract paths. Cloud mocks establish API behavior only. Repeat final acceptance through the authenticated canonical origin after an authorized rollout.

| Scenario | Required evidence |
| --- | --- |
| Existing funded v9 user, warm browser | Same passkey, L1/L2 addresses, name, storage namespace and balances after reload; private transfer and withdrawal settle. |
| Existing user, clean browser | Same identity recovered from chain/profile history without old local cache; no new registration offer for an owned name. |
| Factory-roll branch, if required | Old factory identity wins for an existing user; a new user uses the intended new factory; sponsorship is selected from the source ClaimFPC. |
| Existing v6–v8 assets | Each supported historical source remains discoverable, spendable or recoverable with its actual artifacts, endpoint and sponsorship. |
| New user | Passkey creation, name registration, initial funding, deposit, private transfer and withdrawal complete. |
| Old deposit funded before cutover | Settles to the original token/account after cutover without replacing its stored source. |
| Old address funded after cutover | Still settles or exposes a tested recovery path; no dependency on reloading the new UI. |
| Old funded registration and new registration | Both complete across the reviewed controller transition with original fee and consent rules. Include interrupted registration. |
| Withdrawal in flight | Burn before release, finalization after release; retry cannot double-burn or replace the original recipient. |
| Direct and email paylinks | Old links claim, swap, expire and refund correctly. Test unregistered claimants, email proof binding and historical token selection. |
| Withdrawal/swap pair | Both operations reach terminal settlement; rejected quote or unknown source causes no burn. Relayer restart retains the pair. |
| Existing tab during publication | Old assets and SQLite runtime remain compatible; operation completes while a new tab loads the new release. |
| Plan interruption | Stop after artifact push, first L1 broadcast, API preparation, migration and activation; resume only from checked state. Partial Terraform apply requires a residual plan. |
| Publication interruption | Stop after profile upload, asset upload, proxy update, entrypoint switch and before completion stamp; detect the actual mixed state and recover without overwriting another release. |
| Drift and ownership | Changed profile ETag, workflow ref, chain binding or Terraform state blocks apply. Reused resources cannot enter a destroy or replacement set implicitly. |
| Rollback and forward recovery | Compatible prior bundle/API restores service without hiding new funds or generations. Schema rollback is unnecessary; reapplying the fixed release converges. |
| Minimal change | Adoption and frontend-only plans create zero contracts. A verifier or service change affects only the measured dependency closure. |

The old-wallet/new-profile and new-wallet/old-profile combinations are separate tests. So are old-API/new-wallet and new-API/old-wallet. A canary origin, a green unit suite or a fork-only L1 rehearsal cannot replace these checks.

## 7. Rollback and stop conditions

Before each live change, retain the previous build assets, profile and manifest hashes/object versions, proxy version, API task definition, database migration state, resolver/controller bindings and plan digest. Keep funds and personal data out of shared reports.

Before activating new contracts or registrations, a frontend rollback can restore the previous verified serving entrypoints if its profile/API compatibility still holds. After a new generation has users or funds, the rollback target must continue to recognize that generation. Do not erase appended history or revert to a bundle that cannot expose the new assets. Prefer a compatibility release or forward repair when on-chain state has advanced. A portal's ownership renunciation and completed registrations cannot be undone by restoring S3 files.

Stop promotion for any account identity change, missing historical balance, new registration prompt for an existing name, stranded funded address, wrong-source sponsorship, unexplained contract deployment, infrastructure replacement, denied observation or unresolved drift. Preserve the old services and investigate; do not clear user storage or rotate identity keys to make the test pass.

## 8. Delivery and command boundary

Deliver implementation as reviewable stack layers: adopted-label/resource reuse; canonical release observation and publication; preserved-registry transitions; wallet identity/artifact compatibility; and the complete CLI/browser rehearsal. Use `gh stack` for those layers. The current task implements and validates those extensions; it does not deploy them.

Existing `plan`, saved-plan `apply`, artifact targets and separate `approve-pcr0`, `publish`, `cutover`, `fund` and `frontend` operations remain the execution interface. After baseline capture, check in a canonical desired file and use the same file, source revisions and AWS profiles for every plan/apply pair. Save each plan after prerequisite outputs exist. Keep its private `.files` directory with the plan. Do not reuse the earlier fresh-generation saved plans after changing contract identities or publication targets.

The schema now accepts a canonical desired file. A ready-to-run file is not supplied because the protected live baseline, versioned viewer credential reference, code/instance hashes and complete historical artifact catalog have not been captured for this release. Do not substitute placeholders for those inputs. Use `labels.v9.mode: adopted`, retain v6–v8 as external snapshots, select the actual external environment addresses, and omit `zkMoney.claimFpc` for the first release.

After those inputs exist, the read-only command is:

```sh
./deploy/deploy plan --env staging --file deployments/canonical-staging.json --operation frontend --target frontend/canonical-staging --out /tmp/canonical-staging-frontend.plan.json --profile oxide --frontend-profile obsidion --frontend-checkout /home/mitch/.herdr/worktrees/obsidion-wallet/mitch-desired-wallet-source-exits
```

`oxide` and `obsidion` are the local AWS profile names used in the earlier preparation; verify their account identities. Review the saved graph for zero contract creations, no account-service writes, unchanged history and the exact publication baseline. Keep the plan and its `.files` directory. The later authorized execution uses the same arguments with `frontend --plan /tmp/canonical-staging-frontend.plan.json` in place of `plan --operation frontend --target frontend/canonical-staging --out ...`. Do not execute it under the current code-and-plan authorization.

For a later managed label, declare `contracts.mode: mixed`, explicit `runtimeGeneration`, per-node pins and reviewed pointer transitions. `zkMoney.claimFpc` can prepare a new managed ClaimFPC; it is rejected for an adopted label. Save separate plans for prerequisites and each publication/cutover phase. Do not bypass a blocked compatibility observation.

Completion means the canonical wallet is deployed through the framework, the first release used zero new contracts, the user-continuity matrix passed, and any later protocol release has an explicit, minimal replacement report. It does not mean the previous generation was retired.


## 9. Prepared two-command rollout

The operator runbook is [deploy/STAGING.md](../deploy/STAGING.md). `deploy/staging-adopt` performs the zero-contract compatibility release. `deploy/staging-upgrade` performs the later protocol release. Both default to read-only dry runs; `--execute` runs saved plans. A local release bundle pins the code revisions, public inputs and historical artifacts. A session retains its pending saved plan for retries. The phase selector cannot advance across an incomplete external check or another phase. Bootstrap replacements and unrelated updates are rejected.

Authenticated staging checks confirmed 25 required historical classes and 22 public instances. The standard initializerless admin account is private; its absence from public instance discovery is expected. The existing ClaimFPC configuration hash matches both the live state and the configuration required by the new tuple. Preserve that ClaimFPC and its subscriptions. The viewer credential comes from the versioned CloudFront key-value store reference; the Aztec node key comes from a pinned SSM parameter version. Neither credential value is saved in the desired file.

The checked new-protocol closure retains the resolver verifier, all three refund relation libraries, OperationExecutor and the FPC funder. It requires 13 new L1 contracts and a new L2 token and broadcaster. Verifier comparisons fill constructor immutables with read-only creation calls before comparing runtime instructions and linked libraries. Raw artifact runtime bytes contain zero placeholders and cannot prove a mismatch by themselves.

Three tests on a local fork of the actual v9 contracts passed: old registration funded before the pointer switch, old registration funded after it, and new-protocol registration through the retained account factory. Each installs the passkey key and notifies the retained ClaimFPC. These tests use a local domain authority and do not send live transactions. The production wallet build passed canonical release-object, passkey RP and unchanged SQLite runtime checks. Browser and live settlement acceptance remain required.

The narrow `next` runtime bootstrap plan has 39 creates, five updates and no deletes. Full service plans depend on its future public gateway handles. The upgrade command saves those plans after the prerequisite apply. It retains the old runtime, canonical account database and historical profiles. No live apply is part of preparation.
