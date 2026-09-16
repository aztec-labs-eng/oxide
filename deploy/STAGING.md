# Deploy wallet.staging.zk.money

Run these commands from the prepared Oxide worktree. Keep the wallet worktree at the revision in `.deploy-plans/staging/release.json`. Keep both SSO sessions active: `oxide-staging` and `zkmoney-staging`.

## Two commands

```sh
./deploy/staging-adopt --execute
./deploy/staging-upgrade --execute
```

Run the first command, then do the adoption checks below. The second command asks you to confirm those checks before it changes staging. Each command defaults to a dry run when you omit `--execute`.

To repeat the preparation checks without deploying:

```sh
./deploy/staging-adopt --dry-run
./deploy/staging-upgrade --dry-run
```

The prepared public inputs and historical artifacts are in `.deploy-plans/staging/`, not `/tmp`. This directory is ignored by Git. The release file pins both repository revisions, the built deployment implementation, and input checksums. The scripts stop if a checkout or input changes. This bundle is specific to this worktree and staging baseline; do not copy it to another environment or replace its checksums to bypass drift.

## 1. Adopt the current deployment

The adoption command saves and applies an immutable artifact publication plan, checks public artifact delivery, then saves and applies a canonical wallet plan. It publishes the compatibility wallet at `https://wallet.staging.zk.money`. It keeps profile `staging-v5`, version `0.11.0`, all historical versions, the account API and database, and passkey RP `staging.zk.money`.

This command creates **zero L1 and zero L2 contracts**. Its only write targets are the checked public artifacts and the canonical frontend release. It does not deploy or migrate the account service.

After the command completes:

1. Open the canonical wallet with an existing funded account. Unlock with its existing passkey. Check its name, L1 account, L2 account and balances.
2. Recover the same account in a clean browser profile. Check that it does not ask you to register again.
3. Check an existing balance and an exit operation. Keep an old tab open and check that it can finish an operation after publication. Keep any existing paylinks and pending deposits for the final checks.

Stop if an identity or balance differs. Do not clear browser storage as a fix. The second command requires these checks to pass.

## 2. Deploy the new protocol

The upgrade command verifies the adoption receipt, rehearses three registration paths against a local fork of the actual v9 contracts, and prepares the isolated `next` runtime. The fork uses local test keys and sends no transactions to Sepolia.

It saves and applies the bootstrap plan, reads the resulting gateway and service URLs, then saves a fresh plan for each available deployment phase. It builds and publishes artifacts, deploys contracts and services, approves the enclave measurement, publishes the additive manifest, changes the checked resolver/controller pointers, and promotes the canonical wallet. A phase runs only when its dependency checks permit it. A failed or blocked check stops execution.

The candidate uses protocol label `v10` and app profile version `0.12.0`. It retains:

- NameRegistry, AccountMetadataRegistry, NamePortal, account factory and account implementation.
- The current ClaimFPC, its configuration, subscriptions and FPC funder.
- OperationExecutor, the resolver verifier and its libraries, and all three refund relation libraries.
- All old manifest entries, profile versions, services and token instances.

The checked replacement set has **13 L1 contracts**: SIPAFactory, SIPAResolver, CompatibleRegistrationController, three refund verifiers, Pool, two SIPA implementations, FirstProverProofSubmitter, OxidePortal, and two subsidy managers. The new portal also needs its own L2 token and broadcaster. The old pool stays bound to the old portal. See `.deploy-plans/staging/replacement-report.json` for addresses and reasons, and `verifier-runtime.json` for verifier and library comparisons.

The reviewed bootstrap prerequisite has 39 creates, five updates and no deletes. It creates the new runtime and updates deployment permissions and an ECR tag. The script excludes unrelated monitoring replacements and rejects deletions or updates outside the reviewed set. It does not apply wallet infrastructure or WAF changes.

After promotion, repeat the returning-user and clean-browser checks. Test a new registration, a new deposit, a private transfer and a withdrawal. Check old direct/email paylinks and an old deposit address funded after the switch. Confirm that old balances stay visible on their original token. The command does not move user funds or retire old services.

## Evidence and limits

Preparation checked live account/API/database identities, authenticated serving configuration, historical L2 classes, public instances, account derivation, and the immutable ClaimFPC hash. A production wallet build passed release-object validation, including the unchanged SQLite WASM/worker pair. Fork tests cover old registrations funded before and after the controller switch, plus new-protocol registration through the retained account factory; each includes a notification to the retained ClaimFPC.

A dry run cannot produce the final service Terraform plans before the bootstrap gateway handles exist. The upgrade command produces those plans after bootstrap apply. Local builds and fork checks do not prove a live enclave, settlement, passkey interaction, or the browser acceptance checks. Those remain execution gates. No deployment, workflow dispatch, artifact publication, or contract transaction was performed during preparation.

## Retry and recovery

Each run prints its evidence directory under `.deploy-plans/staging/runs/`. Keep every plan with its adjacent `.files` directory. Logs, receipts and session files are local and use restricted permissions.

If a deployment phase stops, inspect its log and retry the same command. The session resumes its exact pending saved plan. It does not generate another canonical request over a partial release. A completed adoption retry verifies the recorded release and performs no publication.

An interrupted bootstrap apply requires inspection and a reviewed residual Terraform plan. The script stops instead of replacing that plan automatically. Input drift, another canonical publisher, or a moved workflow ref also requires a new reviewed release or residual request. Do not delete the session, receipt, cloud lock or old profile history to force progress.

Keep other staging publishers idle during the rollout. After the new protocol has users or funds, use a compatible frontend rollback or forward repair that still exposes both versions. Do not restore a profile that hides the new version, destroy the old fleet, or freeze the old portal as part of this run.
