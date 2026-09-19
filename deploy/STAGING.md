# Deploy the staging protocol

Run this command from the prepared Oxide worktree. Keep the `oxide-staging` SSO session active. The command needs no wallet checkout and no wallet credentials.

## One command

```sh
./deploy/staging-upgrade --execute
```

The command defaults to a dry run when you omit `--execute`:

```sh
./deploy/staging-upgrade --dry-run
```

The prepared public inputs are in `.deploy-plans/staging/`, not `/tmp`. This directory is ignored by Git. The release file pins the repository revision, the built deployment implementation, and input checksums. The script stops if the checkout or an input changes. This bundle is specific to this worktree and staging baseline; do not copy it to another environment or replace its checksums to bypass drift.

## Deploy the new protocol

The upgrade command reads the current chain state, rejects a blocked chain preview, and prepares the isolated `next` runtime. It saves and applies the bootstrap plan, reads the resulting gateway and service URLs, then saves a fresh plan for each available deployment phase in the order converge, approve-pcr0, publish, cutover, fund. It builds and publishes artifacts, deploys contracts and services, approves the enclave measurement, publishes the additive manifest, changes the checked resolver and controller pointers, and sends the declared test funding. A phase runs only when its dependency checks permit it. A blocked check stops the work that depends on it; independent work in the same phase proceeds. The command stops when a phase fails or when no phase can advance. The rollout is complete when every node of the desired graph is complete and unblocked.

The FPC funder of a managed label must be a registration fee beneficiary before the fleet and the manifest can proceed. The staging domain owner is the wallet's KMS key, which Oxide does not hold. When the funder is absent, the plan is blocked and prints the exact `addBeneficiary` call for that owner. Send it from the wallet side, then run the command again.

The reviewed bootstrap prerequisite creates the new runtime and updates deployment permissions and an ECR tag. The script excludes unrelated monitoring replacements and rejects deletions or updates outside the reviewed set.

After the rollout, the wallet publishes its own profile and frontend from its repository against the published manifest. Test a new registration, a new deposit, a private transfer and a withdrawal from that frontend. The command does not move user funds or retire old services.

## Evidence and limits

A dry run cannot produce the final service Terraform plans before the bootstrap gateway handles exist. The upgrade command produces those plans after bootstrap apply. Local builds do not prove a live enclave or settlement. Those remain execution gates.

## Retry and recovery

Each run prints its evidence directory under `.deploy-plans/staging/runs/`. Keep every plan with its adjacent `.files` directory. Logs, receipts and session files are local and use restricted permissions.

If a deployment phase stops, inspect its log and retry the same command. The session resumes its exact pending saved plan.

A bundle sealed before the current deployment implementation holds plans that the implementation digest refuses. Inspect the pending operations in its session and reconcile them. Move the whole bundle directory, with its session and receipts, out of `.deploy-plans/staging/` as a record. Seal a fresh bundle at that path and run the command again. A retired session left in place stops the command: it names another release bundle.

An interrupted bootstrap apply requires inspection and a reviewed residual Terraform plan. The script stops instead of replacing that plan automatically. Input drift also requires a new reviewed release. Do not delete the session, receipt or cloud lock to force progress.

Keep other staging publishers idle during the rollout. Do not destroy the old fleet or freeze the old portal as part of this run.
