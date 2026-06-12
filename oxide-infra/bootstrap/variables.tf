# Defaults target the dev account (694559095512). Apply to another account/env
# by passing `-var-file=envs/<env>.tfvars` and matching the backend key.

variable "account_id" {
  description = "12-digit AWS account ID this bootstrap targets. One account per env."
  type        = string
  default     = "694559095512"
  validation {
    condition     = can(regex("^[0-9]{12}$", var.account_id))
    error_message = "account_id must be a 12-digit AWS account ID."
  }
}

variable "env_name" {
  description = "Logical env name (dev | staging | prod | mitch). Drives resource naming, SSM/secret prefixes, and OIDC subjects."
  type        = string
  default     = "dev"
  validation {
    condition     = contains(["dev", "staging", "prod", "mitch"], var.env_name)
    error_message = "env_name must be one of dev, staging, prod, mitch."
  }
}

variable "region" {
  description = "Primary region. us-east-1 is required — CloudFront ACM certs must live there and the stack is pinned to it."
  type        = string
  default     = "us-east-1"
}

# Account-global singletons (Terraform state backend, account-baseline settings, the GitHub OIDC
# provider, and the read-only CI role) exist once per AWS account, not once per env. Exactly one env
# owns them; co-resident envs in the same account reuse them. `dev` owns them in the dev account.
# A co-resident env (e.g. `mitch`, sharing the dev account) sets this false: it skips creating the
# singletons and reads the OIDC provider as a data source. Resource names that lack an env suffix
# (ECR repos, the deploy role) get a `-<env>` suffix for non-owner envs so they stay isolated; the
# owner env keeps the bare names it already applied.
variable "manage_account_globals" {
  description = "True only for the env that owns this account's shared singletons (state backend, account baseline, OIDC provider, ci-readonly). Co-resident envs in the same account set false and reuse them."
  type        = bool
  default     = true
}

variable "ec2_key_name" {
  description = "EC2 key pair name for the TEE host launch template. Created out-of-band (see README) and referenced by name; replacing it forces a new launch-template version."
  type        = string
  default     = "oxide-tee-dev"
}

variable "github_owner" {
  description = "GitHub org owning the oxide repo."
  type        = string
  default     = "aztec-labs-eng"
}

variable "oxide_repo" {
  description = "Repo name (without owner) holding the per-version deploy workflow (assumes the scoped deploy role) and the plan-only infra CI (assumes ci-readonly)."
  type        = string
  default     = "oxide"
}

variable "state_bucket_name" {
  description = "Override for the dedicated state-backend bucket name. Default is oxide-infra-tfstate-<account-id>. Must match backend.s3.tf."
  type        = string
  default     = ""
}

variable "lock_table_name" {
  description = "DynamoDB lock table name. Must match backend.s3.tf."
  type        = string
  default     = "oxide-infra-tfstate-locks"
}

variable "state_kms_alias" {
  description = "Alias for the KMS key encrypting state objects. Must match backend.s3.tf kms_key_id."
  type        = string
  default     = "alias/oxide-infra-tfstate"
}
