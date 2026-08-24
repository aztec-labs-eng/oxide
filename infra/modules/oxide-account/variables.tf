variable "account_id" {
  description = "12-digit AWS account ID this baseline targets. The provider must already be assumed into this account; the value here is asserted at plan time and embedded into tags + role trust policies."
  type        = string
  validation {
    condition     = can(regex("^[0-9]{12}$", var.account_id))
    error_message = "account_id must be a 12-digit AWS account ID."
  }
}

variable "env_name" {
  description = "Logical environment name declared in infra/environments.yaml. Used in tags and resource names."
  type        = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,30}$", var.env_name))
    error_message = "env_name must be 2-31 lowercase letters, digits, or hyphens."
  }
}

variable "common_tags" {
  description = "Tags merged into the module's default tag set."
  type        = map(string)
  default     = {}
}
