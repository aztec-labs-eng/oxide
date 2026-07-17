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
  description = "Logical env name (dev | staging | prod). Drives resource naming, SSM/secret prefixes, and OIDC subjects."
  type        = string
  default     = "dev"
  validation {
    condition     = contains(["dev", "staging", "prod"], var.env_name)
    error_message = "env_name must be one of dev, staging, prod."
  }
}

variable "region" {
  description = "Primary region. us-east-1 is required — CloudFront ACM certs must live there and the stack is pinned to it."
  type        = string
  default     = "us-east-1"
}

variable "l1_chain_id" {
  description = "L1 chain id this env's portals bind to (1 = Ethereum mainnet, 11155111 = Sepolia, 31337 = local anvil). Published to /oxide/<env>/l1/chain-id."
  type        = string
  default     = "11155111"
  validation {
    condition     = can(regex("^[0-9]+$", var.l1_chain_id))
    error_message = "l1_chain_id must be a decimal chain id string."
  }
}

variable "ec2_key_name" {
  description = "EC2 key pair name for the TEE host launch template. Created out-of-band (see README) and referenced by name; replacing it forces a new launch-template version."
  type        = string
  default     = "oxide-tee-dev"
}

variable "svc_host_instance_type" {
  description = "Per-account override for the service-host instance type. Null uses the module default."
  type        = string
  default     = null
  validation {
    condition     = var.svc_host_instance_type != null && trimspace(var.svc_host_instance_type) != ""
    error_message = "svc_host_instance_type must not be null or empty."
  }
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
