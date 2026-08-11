# oxide-account

Per-account baseline. Applied once per workload account (`oxide-dev`, `oxide-staging`, `oxide-prod`). Scope is deliberately workload-side only — this module **never** touches the Org root, OUs, Identity Center, account creation, or the org-level `aztec-ca-sentinel` CloudTrail (all of those are aztec-labs-owned).

## What it does

- Asserts the AWS provider is assumed into `var.account_id` (postcondition on `aws_caller_identity`). Refuses to apply against the wrong account.
- Emits `default_tags` for callers to merge into their provider's `default_tags` block.

## What it does NOT do

- No account-wide baselines (EBS default encryption, the account-level S3 public-access block) — those are account-level provisioning owned outside oxide-infra.
- No CloudTrail (org-level `aztec-ca-sentinel` in `eu-west-2` already covers audit).
- No OUs, accounts, or Identity Center config (managed from `278380418400`).
- No KMS keys beyond what the bootstrap stack already creates for the state bucket; per-deployment-env keys are added as needed.

## Usage

```hcl
provider "aws" {
  region = "us-east-1"
  default_tags { tags = module.account.default_tags }
}

module "account" {
  source     = "../../modules/oxide-account"
  account_id = "694559095512"
  deployment_env_name   = "dev"
}
```
