variable "account_id" {
  description = "12-digit AWS account ID this baseline targets. The provider must already be assumed into this account; the value here is asserted at plan time and embedded into tags + role trust policies."
  type        = string
  validation {
    condition     = can(regex("^[0-9]{12}$", var.account_id))
    error_message = "account_id must be a 12-digit AWS account ID."
  }
}

variable "env_name" {
  description = "Logical env name, one of local | dev | staging | prod | mitch. Used in tags and resource names."
  type        = string
  validation {
    condition     = contains(["local", "dev", "staging", "prod", "mitch"], var.env_name)
    error_message = "env_name must be one of local, dev, staging, prod, mitch."
  }
}

# The account-wide baseline settings (default EBS encryption, the account-level S3 public-access
# block) are singletons per AWS account. The env that owns this account's shared infrastructure
# manages them; a co-resident env in the same account leaves them alone (they're already set) and
# sets this false.
variable "manage_baseline" {
  description = "Whether to manage the account-wide baseline (default EBS encryption, S3 account public-access block). One env per account owns these; co-resident envs set false."
  type        = bool
  default     = true
}

# tflint-ignore: terraform_unused_declarations
variable "region" {
  description = "Primary region for this account. Defaults to us-east-1. Currently informational — kept for caller symmetry; future region-aware resources in this module will consume it."
  type        = string
  default     = "us-east-1"
}

variable "observability_account_id" {
  description = "Account ID that will own the CloudWatch cross-account observability sink. The role is created with a placeholder principal that can be tightened later. Leave empty to disable the role entirely."
  type        = string
  default     = ""
}

variable "common_tags" {
  description = "Tags merged into the module's default tag set."
  type        = map(string)
  default     = {}
}
