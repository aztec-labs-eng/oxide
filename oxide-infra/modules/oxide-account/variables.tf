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
