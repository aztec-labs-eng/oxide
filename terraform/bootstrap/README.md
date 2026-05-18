# terraform/bootstrap

One-shot stack that creates the artifacts every other env depends on:

- S3 state bucket `oxide-tfstate-<account-id>` (versioned, KMS-encrypted, public access blocked, `prevent_destroy = true`).
- DynamoDB lock table `oxide-tfstate-locks` (PITR + SSE).
- KMS key + alias `alias/oxide-tfstate` (key rotation enabled, 30-day deletion window).
- Account baseline via `../modules/oxide-account` (EBS default encryption, account-level S3 public-access block, observability viewer role placeholder).

Phase 0 target: `oxide-dev` (= account `694559095512`, region `us-east-1`).

## What is intentionally NOT here

- **No Org root / OU / Identity Center / org-level CloudTrail.** aztec-labs owns those (mgmt account `278380418400`, org `o-52h87hybly`, audit trail `aztec-ca-sentinel` in `eu-west-2`). The bootstrap module never touches them.
- **No `oxide-tee-test` CFN stack** or any `StackSet-AWS-QuickSetup-SSM-*` stack. They keep running undisturbed — Phase 4 migrates `oxide-tee-test` via behavior-equivalence test; the StackSets are managed from the Org mgmt account and aren't ours.
- **No GitHub OIDC.** That's `terraform/modules/github-oidc/`, called from `terraform/envs/dev/`.

## First-time apply (local state → S3 migration)

This is the only time you ever apply with local state. Don't skip the back-up step — the local `terraform.tfstate` is the **only** record of the bucket + lock table until migration succeeds.

```bash
export AWS_PROFILE=oxide
aws sts get-caller-identity   # confirm 694559095512

cd terraform/bootstrap

# 1. Local-state apply.
terraform init                     # local backend
terraform plan -out plan.bin
terraform apply plan.bin

# 2. Back up local state before migrating.
cp terraform.tfstate "$HOME/oxide-bootstrap-state-$(date -u +%Y%m%dT%H%M%SZ).tfstate.bak"

# 3. Flip to the S3 backend and migrate.
mv backend.s3.tf.disabled backend.s3.tf
terraform init -migrate-state -force-copy

# 4. Sanity-check the migrated state.
terraform state list
terraform plan      # must show "No changes."
```

After step 4 the local `terraform.tfstate` is no longer authoritative. Delete it (`rm terraform.tfstate*`) once you've confirmed the S3 copy is healthy.

## Re-running the bootstrap

After migration, `terraform plan` should always show "No changes" against a clean working tree. If you ever need to evolve the bootstrap (rotate keys, add a tag), edit the module and apply against the S3 backend like any other env.

## Recovery if migration goes wrong

- The local-state backup from step 2 is the source of truth. Restore it as `terraform.tfstate`, run `terraform init` (local backend), confirm `terraform plan` is clean, and retry the migrate step.
- If the S3 bucket exists but state never made it in, you can re-run `terraform init -migrate-state` after restoring the backup; Terraform will overwrite the empty S3 object.
- If the bucket itself is missing or partly created, you have to re-apply locally. `prevent_destroy = true` on the bucket + lock table makes accidental deletion hard, but a manual `aws s3 rb` will defeat it — don't.

## Boundary with the existing CFN stacks

Terraform manages only the resources declared in this module. The pre-existing CloudFormation stacks live alongside untouched:

- `oxide-tee-test` (live test rig from `enclave/aws/stack.yaml`; Phase 4 imports it into Terraform).
- `StackSet-AWS-QuickSetup-SSM-*` (org-managed; not ours).

If you `terraform destroy` this module, those stacks are unaffected (different resource types, no Terraform state ownership). If you `aws cloudformation delete-stack oxide-tee-test`, Terraform is unaffected. Keep the boundary clean by never editing the CFN stack through Terraform until the Phase 4 import.
