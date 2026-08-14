variable "account_id" {
  description = "12-digit AWS account ID this baseline targets. The provider must already be assumed into this account; the value here is asserted at plan time and embedded into tags + role trust policies."
  type        = string
  validation {
    condition     = can(regex("^[0-9]{12}$", var.account_id))
    error_message = "account_id must be a 12-digit AWS account ID."
  }
}

variable "deployment_env_name" {
  description = "Logical env name, one of dev | staging | sandbox | prod. Used in tags and resource names."
  type        = string
  validation {
    condition     = contains(["dev", "staging", "sandbox", "prod"], var.deployment_env_name)
    error_message = "deployment_env_name must be one of dev, staging, sandbox, prod."
  }
}

variable "common_tags" {
  description = "Tags merged into the module's default tag set."
  type        = map(string)
  default     = {}
}
