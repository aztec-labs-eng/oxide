variable "description" {
  description = "Human-readable key description (shown in the KMS console)."
  type        = string
}

variable "alias" {
  description = "Alias name, including the `alias/` prefix."
  type        = string
  validation {
    condition     = can(regex("^alias/", var.alias))
    error_message = "alias must start with `alias/`."
  }
}

variable "policy_json" {
  description = "Inline key policy JSON. Leave null to use the AWS-managed default root policy and attach an aws_kms_key_policy at the call site (needed when the policy references resources that depend on this key)."
  type        = string
  default     = null
}

variable "deletion_window_in_days" {
  description = "Waiting period before KMS permanently deletes a destroyed key. Use 7 only for disposable environments."
  type        = number
  default     = 30
  validation {
    condition     = var.deletion_window_in_days >= 7 && var.deletion_window_in_days <= 30
    error_message = "deletion_window_in_days must be between 7 and 30."
  }
}
