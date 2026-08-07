variable "deployment_env_name" {
  description = "Environment slug. Parameter names are forced to `/oxide/<deployment-env>/<key>` so the IAM wildcard `arn:aws:ssm:*:*:parameter/oxide/<deployment-env>/*` always matches everything in one place."
  type        = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,30}$", var.deployment_env_name))
    error_message = "deployment_env_name must be lowercase, start with a letter, 2-31 chars (letters/digits/hyphen)."
  }
}

variable "parameters" {
  description = <<-EOT
    Map of parameter-key → spec. The full SSM name is `/oxide/<deployment-env>/<key>`;
    don't include the prefix in the key.

    `type` is `String` or `StringList`. `SecureString` is refused — secrets
    live in Secrets Manager (terraform/modules/secrets/).

    `value` is the plain-text value written to SSM. For StringList,
    comma-separate the entries (SSM's native format).

    `tier` is `Standard` (default, 4 KiB max) or `Advanced` (8 KiB max,
    paid). Advanced unlocks parameter policies (expiration, notification)
    but costs ~$0.05/parameter/month — only worth it for parameters that
    use those features.
  EOT
  type = map(object({
    description = string
    type        = optional(string, "String")
    value       = string
    tier        = optional(string, "Standard")
    data_type   = optional(string, null)
    tags        = optional(map(string), {})
  }))
  default = {}
  validation {
    condition = alltrue([
      for k, _ in var.parameters : can(regex("^[a-z][a-z0-9._/-]{0,254}$", k))
    ])
    error_message = "Parameter keys must be lowercase, start with a letter, and use only [a-z0-9._/-]."
  }
  validation {
    condition = alltrue([
      for _, spec in var.parameters : contains(["String", "StringList", "SecureString"], spec.type)
    ])
    error_message = "Each parameter type must be one of String, StringList, SecureString (SecureString is then rejected by a precondition with a clearer message)."
  }
  validation {
    condition = alltrue([
      for _, spec in var.parameters : contains(["Standard", "Advanced"], spec.tier)
    ])
    error_message = "Each parameter tier must be Standard or Advanced."
  }
}

variable "tags" {
  description = "Tags applied to every parameter. Merged with per-parameter tags."
  type        = map(string)
  default     = {}
}
