# oxide-account

Per-account baseline. Applied once per workload account (`oxide-dev`, `oxide-staging`, `oxide-prod`). Scope is deliberately workload-side only — this module **never** touches the Org root, OUs, Identity Center, account creation, or the org-level `aztec-ca-sentinel` CloudTrail (all of those are aztec-labs-owned, see `devops.md` §D1).

## What it does

- Asserts the AWS provider is assumed into `var.account_id` (postcondition on `aws_caller_identity`). Refuses to apply against the wrong account.
- Enables EBS default encryption.
- Enables the account-level S3 public-access block (4 flags).
- Optionally provisions a `CrossAccountObservabilityViewer` IAM role with `CloudWatchReadOnlyAccess`, trusted by `var.observability_account_id`. Disabled when the input is empty (Phase 0 default; Phase 6 fills it in).
- Emits `default_tags` for callers to merge into their provider's `default_tags` block.

## What it does NOT do

- No CloudTrail (org-level `aztec-ca-sentinel` in `eu-west-2` already covers audit).
- No OUs, accounts, or Identity Center config (managed from `278380418400`).
- No KMS keys (the bootstrap stack creates the state-bucket KMS key; per-env keys are added as needed in later phases).

## Usage

```hcl
provider "aws" {
  region = "us-east-1"
  default_tags { tags = module.account.default_tags }
}

module "account" {
  source     = "../../modules/oxide-account"
  account_id = "694559095512"
  env_name   = "dev"
  region     = "us-east-1"
}
```
